'use strict';

const SIZE = 8;
const indexOf = (row, col) => row * SIZE + col;
const inside = (row, col) => row >= 0 && row < SIZE && col >= 0 && col < SIZE;
const directions = {
  white: [[-1, -1], [-1, 1]],
  black: [[1, -1], [1, 1]],
  king: [[-1, -1], [-1, 1], [1, -1], [1, 1]]
};

function createInitialState() {
  const board = Array(64).fill(null);
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < SIZE; col += 1) {
      if ((row + col) % 2 === 1) board[indexOf(row, col)] = { color: 'black', king: false };
    }
  }
  for (let row = 5; row < SIZE; row += 1) {
    for (let col = 0; col < SIZE; col += 1) {
      if ((row + col) % 2 === 1) board[indexOf(row, col)] = { color: 'white', king: false };
    }
  }
  return {
    board,
    turn: 'white',
    forcedFrom: null,
    moveNumber: 0,
    lastMove: null,
    gameOver: false,
    winner: null
  };
}

function directionsFor(piece) {
  return piece.king ? directions.king : directions[piece.color];
}

function pieceMoves(state, from, capturesOnly = false) {
  const piece = state.board[from];
  if (!piece) return [];
  const row = Math.floor(from / SIZE);
  const col = from % SIZE;
  const moves = [];
  for (const [dr, dc] of directionsFor(piece)) {
    const nextRow = row + dr;
    const nextCol = col + dc;
    if (!inside(nextRow, nextCol)) continue;
    const nextIndex = indexOf(nextRow, nextCol);
    const nextPiece = state.board[nextIndex];
    if (!nextPiece && !capturesOnly) {
      moves.push({ from, to: nextIndex, capture: null });
      continue;
    }
    if (nextPiece && nextPiece.color !== piece.color) {
      const landingRow = row + dr * 2;
      const landingCol = col + dc * 2;
      if (inside(landingRow, landingCol)) {
        const landingIndex = indexOf(landingRow, landingCol);
        if (!state.board[landingIndex]) moves.push({ from, to: landingIndex, capture: nextIndex });
      }
    }
  }
  return moves;
}

function getLegalMoves(state) {
  if (!state || state.gameOver) return [];
  const pieces = [];
  if (state.forcedFrom !== null) {
    pieces.push(state.forcedFrom);
  } else {
    for (let index = 0; index < state.board.length; index += 1) {
      if (state.board[index]?.color === state.turn) pieces.push(index);
    }
  }
  const captures = [];
  const steps = [];
  for (const from of pieces) {
    const piece = state.board[from];
    if (!piece || piece.color !== state.turn) continue;
    const options = pieceMoves(state, from);
    for (const move of options) {
      if (move.capture !== null) captures.push(move);
      else steps.push(move);
    }
  }
  return captures.length ? captures : (state.forcedFrom === null ? steps : []);
}

function applyMove(state, from, to) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= 64 || to < 0 || to >= 64) {
    return { ok: false, message: 'ตำแหน่งหมากไม่ถูกต้อง' };
  }
  const move = getLegalMoves(state).find((candidate) => candidate.from === from && candidate.to === to);
  if (!move) return { ok: false, message: 'เดินหมากไม่ถูกต้อง หรือมีตาที่ต้องกินก่อน' };

  const board = state.board.map((piece) => piece ? { ...piece } : null);
  const piece = board[from];
  board[from] = null;
  board[to] = piece;
  if (move.capture !== null) board[move.capture] = null;

  let promoted = false;
  if (!piece.king && ((piece.color === 'white' && Math.floor(to / SIZE) === 0) || (piece.color === 'black' && Math.floor(to / SIZE) === 7))) {
    piece.king = true;
    promoted = true;
  }

  const next = {
    ...state,
    board,
    moveNumber: state.moveNumber + 1,
    lastMove: { from, to, capture: move.capture !== null, promoted },
    forcedFrom: null
  };

  if (move.capture !== null && !promoted) {
    const moreCaptures = pieceMoves(next, to, true);
    if (moreCaptures.length) {
      next.forcedFrom = to;
    }
  }

  if (next.forcedFrom === null) {
    next.turn = state.turn === 'white' ? 'black' : 'white';
    const opponentPieces = next.board.some((item) => item?.color === next.turn);
    const opponentMoves = opponentPieces ? getLegalMoves(next) : [];
    if (!opponentPieces || opponentMoves.length === 0) {
      next.gameOver = true;
      next.winner = state.turn;
    }
  }

  Object.assign(state, next);
  return { ok: true, move, state };
}

module.exports = { createInitialState, getLegalMoves, applyMove };
