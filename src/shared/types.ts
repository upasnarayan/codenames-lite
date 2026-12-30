import type { CategoryId } from "./categories.js";

export type Team = "red" | "blue";
export type Identity = Team | "neutral" | "assassin";
export type Role = "operative" | "spymaster";
export type Phase = "lobby" | "clue" | "guess" | "finished";

export interface PlayerView {
  id: string;
  name: string;
  team: Team | null;
  role: Role;
  online: boolean;
}

export interface CardView {
  word: string;
  revealed: boolean;
  identity: Identity | null;
}

export interface Clue {
  word: string;
  count: number;
  team: Team;
}

export interface LogEntry {
  text: string;
  team: Team | null;
}

export interface ClueSuggestion {
  clue: string;
  count: number;
  targets: string[];
  risks: { word: string; identity: Identity }[];
}

export interface BoardConnection {
  label: string;
  clue: string;
  words: string[];
}

export interface TeamStrategy {
  plan: ClueSuggestion[];
  alternatives: ClueSuggestion[];
  uncovered: string[];
  targetCount: number;
}

export interface RoomView {
  code: string;
  category: CategoryId;
  revision: number;
  hostId: string;
  you: string;
  phase: Phase;
  turn: Team;
  winner: Team | null;
  winReason: string | null;
  players: PlayerView[];
  cards: CardView[];
  remaining: Record<Team, number>;
  clue: Clue | null;
  guessesLeft: number;
  guessesMade: number;
  log: LogEntry[];
  expiresAt: number;
  strategy: Record<Team, TeamStrategy> | null;
  connections: BoardConnection[] | null;
}

export type Action =
  | { type: "seat"; team: Team | null; role: Role }
  | { type: "category"; category: CategoryId }
  | { type: "start" }
  | { type: "clue"; word: string; count: number }
  | { type: "guess"; index: number }
  | { type: "end-turn" }
  | { type: "rematch" }
  | { type: "host"; playerId: string };

export interface SessionResponse {
  room: RoomView;
  recoveryCode?: string;
}
