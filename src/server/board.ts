import { randomInt } from "node:crypto";
import type { CategoryId } from "../shared/categories.js";
import type { BoardConnection } from "../shared/types.js";
import { WORD_PACKS } from "./categories.js";
import { CONNECTIONS, type ConnectionGroup } from "./connections.js";

export function shuffled<T>(items: readonly T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function chooseBoard(category: CategoryId): { words: string[]; connections: BoardConnection[] } {
  return assembleBoard(CONNECTIONS[category], WORD_PACKS[category]);
}

export function assembleBoard(
  candidates: readonly ConnectionGroup[],
  vocabulary: readonly string[]
): { words: string[]; connections: BoardConnection[] } {
  const selected = new Set<string>();
  const groups: ConnectionGroup[] = [];
  const clues = new Set<string>();
  for (const connection of shuffled(candidates)) {
    // A clue must be unique on the board and must never be a word on it.
    const clue = connection.clue.toUpperCase();
    if (clues.has(clue) || selected.has(clue)) continue;
    const available = connection.words.filter(word => !selected.has(word) && !clues.has(word) && word !== clue);
    if (available.length < 3) continue;
    clues.add(clue);
    for (const word of shuffled(available).slice(0, randomInt(3, Math.min(4, available.length) + 1))) {
      selected.add(word);
    }
    groups.push(connection);
    if (groups.length === 5) break;
  }
  if (groups.length !== 5) throw new Error("Not enough distinct connection groups for a board.");
  const rest = shuffled(vocabulary.filter(word => !selected.has(word) && !clues.has(word)));
  for (const word of rest.slice(0, 25 - selected.size)) selected.add(word);
  if (selected.size !== 25) throw new Error("Not enough distinct words for a board.");
  const words = shuffled([...selected]);
  return {
    words,
    connections: groups.map(connection => ({
      label: connection.label, clue: connection.clue,
      words: words.filter(word => connection.words.includes(word))
    }))
  };
}
