require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server);

// 1. Conexión a MongoDB
mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('✅ Conectado a MongoDB'))
  .catch(err => console.error('❌ Error MongoDB:', err));

// 2. Modelos de Datos
const userStatsSchema = new mongoose.Schema({
  username: { type: String, unique: true, required: true },
  wins: { type: Number, default: 0 },
  losses: { type: Number, default: 0 },
  draws: { type: Number, default: 0 }
});

const matchSchema = new mongoose.Schema({
  roomCode: { type: String, unique: true, required: true },
  playerX: { type: String, required: true },
  playerO: { type: String, default: null },
  board: { type: [String], default: () => Array(9).fill(null) },
  turn: { type: String, enum: ['X', 'O'], default: 'X' },
  status: { type: String, enum: ['WAITING', 'PLAYING', 'FINISHED'], default: 'WAITING' },
  winner: { type: String, default: null }, // 'X', 'O', 'DRAW', o null
  winningLine: { type: [Number], default: [] },
  createdAt: { type: Date, default: Date.now }
});

const UserStats = mongoose.model('UserStats', userStatsSchema);
const Match = mongoose.model('Match', matchSchema);

// Combinaciones ganadoras
const WIN_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8], // Horizontales
  [0, 3, 6], [1, 4, 7], [2, 5, 8], // Verticales
  [0, 4, 8], [2, 4, 6]             // Diagonales
];

function checkWinner(board) {
  for (const [a, b, c] of WIN_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { winner: board[a], line: [a, b, c] };
    }
  }
  if (!board.includes(null)) {
    return { winner: 'DRAW', line: [] };
  }
  return null;
}

// 3. Autenticación y Estadísticas iniciales
app.post('/api/auth', async (req, res) => {
  const username = req.body.username?.trim();
  if (!username) return res.status(400).json({ error: 'Nombre de usuario requerido' });

  let stats = await UserStats.findOne({ username });
  if (!stats) {
    stats = await UserStats.create({ username });
  }

  const token = jwt.sign({ username }, process.env.JWT_SECRET, { expiresIn: '12h' });
  res.json({ token, stats });
});

// 4. Middleware JWT en Socket.io
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('Autenticación requerida'));
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    socket.username = decoded.username;
    next();
  } catch {
    next(new Error('Token inválido'));
  }
});

// Helper para listar salas disponibles (esperando 2do jugador) en el Lobby
async function broadcastLobby() {
  const openRooms = await Match.find({ status: 'WAITING' })
    .select('roomCode playerX createdAt')
    .sort({ createdAt: -1 })
    .limit(15);
  io.emit('lobby:rooms', openRooms);
}

// 5. Lógica de WebSockets y Salas
io.on('connection', async (socket) => {
  console.log(`🟢 Conectado: ${socket.username}`);
  await broadcastLobby();

  // Crear una sala nueva (el creador siempre es 'X')
  socket.on('room:create', async () => {
    const roomCode = crypto.randomBytes(2).toString('hex').toUpperCase(); // Ej: "A3F1"
    const match = await Match.create({
      roomCode,
      playerX: socket.username
    });

    socket.join(roomCode);
    socket.currentRoom = roomCode;

    socket.emit('room:joined', { match, symbol: 'X' });
    await broadcastLobby();
  });

  // Unirse a una sala existente (el invitado es 'O')
  socket.on('room:join', async (code) => {
    const roomCode = code?.trim().toUpperCase();
    const match = await Match.findOne({ roomCode });

    if (!match) return socket.emit('room:error', 'La sala no existe.');
    if (match.status !== 'WAITING') return socket.emit('room:error', 'La sala ya está llena o terminó.');
    if (match.playerX === socket.username) return socket.emit('room:error', 'Ya estás dentro de esta sala.');

    match.playerO = socket.username;
    match.status = 'PLAYING';
    await match.save();

    socket.join(roomCode);
    socket.currentRoom = roomCode;

    // Notificar al jugador O su símbolo y notificar a toda la sala que inicia el juego
    socket.emit('room:joined', { match, symbol: 'O' });
    io.to(roomCode).emit('game:state', match);
    await broadcastLobby();
  });

  // Realizar jugada en la sala
  socket.on('game:move', async ({ roomCode, index }) => {
    const match = await Match.findOne({ roomCode });
    if (!match || match.status !== 'PLAYING') return;

    // Validar que el usuario pertenece a la sala y es su turno
    const isX = match.playerX === socket.username;
    const isO = match.playerO === socket.username;
    if (!isX && !isO) return;

    const playerSymbol = isX ? 'X' : 'O';
    if (match.turn !== playerSymbol) return;
    if (index < 0 || index > 8 || match.board[index] !== null) return;

    // Aplicar jugada
    match.board[index] = playerSymbol;
    match.markModified('board'); // Necesario en Mongoose para arrays modificados por índice

    // Verificar victoria o empate
    const result = checkWinner(match.board);
    if (result) {
      match.status = 'FINISHED';
      match.winner = result.winner;
      match.winningLine = result.line;

      // Actualizar estadísticas en MongoDB
      if (result.winner === 'DRAW') {
        await UserStats.updateMany(
          { username: { $in: [match.playerX, match.playerO] } },
          { $inc: { draws: 1 } }
        );
      } else {
        const winnerUser = result.winner === 'X' ? match.playerX : match.playerO;
        const loserUser = result.winner === 'X' ? match.playerO : match.playerX;
        await UserStats.updateOne({ username: winnerUser }, { $inc: { wins: 1 } });
        await UserStats.updateOne({ username: loserUser }, { $inc: { losses: 1 } });
      }
    } else {
      // Cambiar turno
      match.turn = match.turn === 'X' ? 'O' : 'X';
    }

    await match.save();
    io.to(roomCode).emit('game:state', match);
  });

  // Pedir revancha en la misma sala
  socket.on('game:rematch', async (roomCode) => {
    const match = await Match.findOne({ roomCode });
    if (!match || match.status !== 'FINISHED') return;

    // Alternar quién empieza con X para mayor justicia
    const prevX = match.playerX;
    match.playerX = match.playerO;
    match.playerO = prevX;
    match.board = Array(9).fill(null);
    match.turn = 'X';
    match.status = 'PLAYING';
    match.winner = null;
    match.winningLine = [];
    await match.save();

    // Avisar a cada jugador su nuevo símbolo
    const socketsInRoom = await io.in(roomCode).fetchSockets();
    for (const s of socketsInRoom) {
      const newSymbol = s.username === match.playerX ? 'X' : 'O';
      s.emit('room:symbolChanged', newSymbol);
    }

    io.to(roomCode).emit('game:state', match);
  });

  // Salir de la sala
  socket.on('room:leave', async (roomCode) => {
    if (!roomCode) return;
    socket.leave(roomCode);
    socket.currentRoom = null;

    const match = await Match.findOne({ roomCode });
    if (match && match.status !== 'FINISHED') {
      // Si un jugador abandona en medio de la partida, se cierra la sala
      match.status = 'FINISHED';
      match.winner = match.playerX === socket.username ? 'O' : 'X';
      await match.save();
      io.to(roomCode).emit('room:abandoned', `${socket.username} abandonó la partida.`);
    }
    await broadcastLobby();
  });

  // Desconexión abrupta (cerrar pestaña)
  socket.on('disconnect', async () => {
    if (socket.currentRoom) {
      const match = await Match.findOne({ roomCode: socket.currentRoom });
      if (match && match.status === 'WAITING') {
        await Match.deleteOne({ _id: match._id });
        await broadcastLobby();
      } else if (match && match.status === 'PLAYING') {
        match.status = 'FINISHED';
        match.winner = match.playerX === socket.username ? 'O' : 'X';
        await match.save();
        io.to(socket.currentRoom).emit('room:abandoned', `${socket.username} se desconectó.`);
      }
    }
  });
});

server.listen(process.env.PORT || 3000, () => {
  console.log(`🚀 Servidor de La Vieja corriendo en http://localhost:${process.env.PORT || 3000}`);
});