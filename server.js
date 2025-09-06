const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// Serve static files
app.use(express.static('public'));
app.use('/uploads', express.static('uploads'));

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    if (!fs.existsSync('uploads')) {
      fs.mkdirSync('uploads');
    }
    cb(null, 'uploads/');
  },
  filename: function (req, file, cb) {
    cb(null, Date.now() + '-' + file.originalname);
  }
});

const upload = multer({ 
  storage: storage,
  limits: {
    fileSize: 500 * 1024 * 1024 // 500MB limit
  }
});

// Store room data - using Map for better performance
const rooms = new Map();
const userSockets = new Map(); // Track user socket connections

// Utility functions
function generateRoomCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let result = '';
  for (let i = 0; i < 6; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

function calculateFileHash(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    
    stream.on('data', data => hash.update(data));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function cleanupEmptyRooms() {
  rooms.forEach((room, roomCode) => {
    if (room.users.length === 0) {
      console.log(`Cleaning up empty room: ${roomCode}`);
      rooms.delete(roomCode);
    }
  });
}

// Routes
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// File upload endpoint
app.post('/upload', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const filePath = req.file.path;
    const fileHash = await calculateFileHash(filePath);
    
    res.json({
      success: true,
      filename: req.file.filename,
      originalName: req.file.originalname,
      hash: fileHash,
      size: req.file.size
    });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: 'Upload failed' });
  }
});

// Background image upload endpoint
app.post('/upload-background', upload.single('background'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    res.json({
      success: true,
      filename: req.file.filename,
      originalName: req.file.originalname
    });
  } catch (error) {
    console.error('Background upload error:', error);
    res.status(500).json({ error: 'Background upload failed' });
  }
});

// Socket.IO connection handling
io.on('connection', (socket) => {
  console.log('User connected:', socket.id);
  
  // Store socket reference
  userSockets.set(socket.id, socket);
  
  // Create room
  socket.on('create-room', (data) => {
    const { username, videoHash, customRoomCode } = data;
    
    let roomCode;
    
    // Use custom room code if provided, otherwise generate
    if (customRoomCode) {
      roomCode = customRoomCode.toUpperCase();
      // Check if room code already exists
      if (rooms.has(roomCode)) {
        socket.emit('room-code-taken', { roomCode });
        return;
      }
    } else {
      // Generate unique room code
      do {
        roomCode = generateRoomCode();
      } while (rooms.has(roomCode));
    }
    
    // Create new room
    const room = {
      code: roomCode,
      host: socket.id,
      hostUsername: username,
      hostOnlyControl: true, // Default to host-only control
      backgroundImage: null,
      users: [{
        id: socket.id,
        username: username,
        isHost: true,
        canControl: true,
        lastActivity: Date.now()
      }],
      videoState: {
        currentTime: 0,
        isPlaying: false,
        videoHash: videoHash,
        lastUpdate: Date.now()
      },
      createdAt: Date.now()
    };
    
    rooms.set(roomCode, room);
    socket.join(roomCode);
    socket.username = username;
    socket.videoHash = videoHash;
    socket.roomCode = roomCode;
    
    socket.emit('room-created', {
      roomCode: roomCode,
      users: room.users,
      hostUsername: username,
      hostOnlyControl: room.hostOnlyControl,
      backgroundImage: room.backgroundImage,
      videoState: room.videoState
    });
    
    console.log(`${username} created room ${roomCode}`);
  });
  
  // Join room
  socket.on('join-room', (data) => {
    const { roomCode, username, videoHash } = data;
    
    if (!rooms.has(roomCode)) {
      socket.emit('error', { message: 'Room not found' });
      return;
    }
    
    const room = rooms.get(roomCode);
    
    // Verify video hash matches
    if (room.videoState.videoHash !== videoHash) {
      socket.emit('hash-mismatch', {
        expected: room.videoState.videoHash,
        received: videoHash
      });
      return;
    }
    
    // Check if user is already in room (prevent duplicates)
    const existingUser = room.users.find(user => user.id === socket.id);
    if (existingUser) {
      socket.emit('error', { message: 'You are already in this room' });
      return;
    }
    
    // Leave any previous rooms
    if (socket.roomCode && socket.roomCode !== roomCode) {
      socket.leave(socket.roomCode);
      // Remove from previous room
      const prevRoom = rooms.get(socket.roomCode);
      if (prevRoom) {
        prevRoom.users = prevRoom.users.filter(user => user.id !== socket.id);
        socket.to(socket.roomCode).emit('user-left', {
          userId: socket.id,
          username: socket.username,
          users: prevRoom.users
        });
      }
    }
    
    socket.join(roomCode);
    socket.username = username;
    socket.videoHash = videoHash;
    socket.roomCode = roomCode;
    
    // Add user to room
    const newUser = {
      id: socket.id,
      username: username,
      isHost: false,
      canControl: !room.hostOnlyControl,
      lastActivity: Date.now()
    };
    
    room.users.push(newUser);
    
    // Send current room state to new user
    socket.emit('room-joined', {
      roomCode: roomCode,
      users: room.users,
      hostUsername: room.hostUsername,
      hostOnlyControl: room.hostOnlyControl,
      backgroundImage: room.backgroundImage,
      videoState: room.videoState,
      isHost: false,
      canControl: newUser.canControl
    });
    
    // Notify other users
    socket.to(roomCode).emit('user-joined', {
      user: newUser,
      users: room.users
    });
    
    console.log(`${username} joined room ${roomCode}`);
  });
  
  // Toggle host-only control
  socket.on('toggle-host-control', () => {
    const roomCode = socket.roomCode;
    if (!roomCode || !rooms.has(roomCode)) return;
    
    const room = rooms.get(roomCode);
    
    // Only host can change this setting
    if (room.host !== socket.id) {
      socket.emit('error', { message: 'Only the host can change control settings' });
      return;
    }
    
    room.hostOnlyControl = !room.hostOnlyControl;
    
    // Update all users' control permissions
    room.users.forEach(user => {
      if (!user.isHost) {
        user.canControl = !room.hostOnlyControl;
      }
    });
    
    // Broadcast to all users in room
    io.to(roomCode).emit('control-mode-changed', {
      hostOnlyControl: room.hostOnlyControl,
      users: room.users
    });
    
    console.log(`Control mode changed in room ${roomCode}: Host-only = ${room.hostOnlyControl}`);
  });
  
  // Set room background
  socket.on('set-background', (data) => {
    const roomCode = socket.roomCode;
    if (!roomCode || !rooms.has(roomCode)) return;
    
    const room = rooms.get(roomCode);
    
    // Only host can change background
    if (room.host !== socket.id) {
      socket.emit('error', { message: 'Only the host can change the background' });
      return;
    }
    
    room.backgroundImage = data.backgroundImage;
    
    // Broadcast to all users in room
    io.to(roomCode).emit('background-changed', {
      backgroundImage: room.backgroundImage
    });
    
    console.log(`Background changed in room ${roomCode}`);
  });
  
  // Handle video state changes
  socket.on('video-action', (data) => {
    const roomCode = socket.roomCode;
    if (!roomCode || !rooms.has(roomCode)) return;
    
    const room = rooms.get(roomCode);
    const user = room.users.find(u => u.id === socket.id);
    
    // Check if user has permission to control video
    if (!user || !user.canControl) {
      socket.emit('error', { message: 'You do not have permission to control playback' });
      return;
    }
    
    const { action, currentTime, timestamp } = data;
    
    // Update room video state
    room.videoState.lastUpdate = timestamp;
    
    switch (action) {
      case 'play':
        room.videoState.isPlaying = true;
        room.videoState.currentTime = currentTime;
        break;
      case 'pause':
        room.videoState.isPlaying = false;
        room.videoState.currentTime = currentTime;
        break;
      case 'seek':
        room.videoState.currentTime = currentTime;
        break;
    }
    
    // Broadcast to all users in room except sender
    socket.to(roomCode).emit('sync-video', {
      action,
      currentTime,
      isPlaying: room.videoState.isPlaying,
      timestamp,
      syncedBy: socket.username
    });
    
    console.log(`${socket.username} ${action} at ${currentTime}s in room ${roomCode}`);
  });
  
  // Handle user activity tracking
  socket.on('user-activity', (data) => {
    const roomCode = socket.roomCode;
    if (!roomCode || !rooms.has(roomCode)) return;
    
    const room = rooms.get(roomCode);
    const user = room.users.find(u => u.id === socket.id);
    
    if (user) {
      user.lastActivity = data.timestamp;
      
      // Broadcast activity to all users in room
      socket.to(roomCode).emit('user-activity', {
        userId: socket.id,
        username: socket.username,
        timestamp: data.timestamp
      });
    }
  });
  
  // Handle chat messages
  socket.on('chat-message', (data) => {
    const roomCode = socket.roomCode;
    if (!roomCode || !rooms.has(roomCode)) return;
    
    const message = {
      username: socket.username,
      message: data.message.substring(0, 500), // Limit message length
      timestamp: Date.now()
    };
    
    // Broadcast to all users in room including sender
    io.to(roomCode).emit('chat-message', message);
    
    console.log(`Chat in ${roomCode} - ${socket.username}: ${message.message}`);
  });
  
  // Request sync (get current video state)
  socket.on('request-sync', () => {
    const roomCode = socket.roomCode;
    if (!roomCode || !rooms.has(roomCode)) return;
    
    const room = rooms.get(roomCode);
    let currentTime = room.videoState.currentTime;
    
    // Calculate current time if video is playing
    if (room.videoState.isPlaying) {
      const timePassed = (Date.now() - room.videoState.lastUpdate) / 1000;
      currentTime += timePassed;
    }
    
    socket.emit('sync-video', {
      action: 'sync',
      currentTime,
      isPlaying: room.videoState.isPlaying,
      timestamp: Date.now()
    });
    
    console.log(`Sync requested by ${socket.username} in room ${roomCode}`);
  });
  
  // Handle disconnect
  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
    
    const roomCode = socket.roomCode;
    if (roomCode && rooms.has(roomCode)) {
      const room = rooms.get(roomCode);
      const userIndex = room.users.findIndex(user => user.id === socket.id);
      
      if (userIndex !== -1) {
        const user = room.users[userIndex];
        room.users.splice(userIndex, 1);
        
        // If host left and there are other users, assign new host
        if (room.host === socket.id && room.users.length > 0) {
          const newHost = room.users[0];
          room.host = newHost.id;
          room.hostUsername = newHost.username;
          newHost.isHost = true;
          newHost.canControl = true;
          
          // Update control permissions for all users
          room.users.forEach(u => {
            if (!u.isHost) {
              u.canControl = !room.hostOnlyControl;
            }
          });
          
          io.to(roomCode).emit('host-changed', { 
            newHost: newHost,
            hostOnlyControl: room.hostOnlyControl
          });
          
          console.log(`Host changed in room ${roomCode}: ${newHost.username}`);
        }
        
        // Notify remaining users
        socket.to(roomCode).emit('user-left', {
          userId: socket.id,
          username: user.username,
          users: room.users
        });
        
        console.log(`${user.username} left room ${roomCode}`);
      }
    }
    
    // Remove socket reference
    userSockets.delete(socket.id);
  });
  
  // Handle socket errors
  socket.on('error', (error) => {
    console.error('Socket error for', socket.id, ':', error);
  });
});

// Periodic cleanup of empty rooms and inactive users
setInterval(() => {
  cleanupEmptyRooms();
  
  // Clean up inactive users (no activity for 5 minutes)
  const fiveMinutesAgo = Date.now() - (5 * 60 * 1000);
  
  rooms.forEach((room, roomCode) => {
    const inactiveUsers = room.users.filter(user => user.lastActivity < fiveMinutesAgo);
    
    inactiveUsers.forEach(user => {
      const socket = userSockets.get(user.id);
      if (socket) {
        socket.disconnect(true);
        console.log(`Disconnected inactive user ${user.username} from room ${roomCode}`);
      }
    });
  });
}, 60000); // Run every minute

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('Shutting down gracefully...');
  
  // Disconnect all sockets
  io.sockets.sockets.forEach(socket => {
    socket.disconnect(true);
  });
  
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Open http://localhost:${PORT} to access the application`);
  console.log('Features:');
  console.log('- Create rooms with custom or auto-generated codes');
  console.log('- Toggle host-only control within rooms');
  console.log('- Set custom room backgrounds');
  console.log('- Real-time user activity tracking');
  console.log('- Improved synchronization with network delay compensation');
  console.log('- Automatic cleanup of inactive users and empty rooms');
});