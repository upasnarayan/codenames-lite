import type { ClueSuggestion, Team, TeamStrategy } from "../shared/types.js";
import type { Room } from "./game.js";

export function strategyFor(room: Room, team: Team): TeamStrategy {
  const targets = room.cards.filter(card => card.identity === team);
  const candidates: ClueSuggestion[] = [];
  for (const connection of room.connections) {
    const clue = connection.clue;
    if (!/^\p{L}{1,32}$/u.test(clue) || room.cards.some(card => card.word.toLowerCase() === clue.toLowerCase())) continue;
    const matches = room.cards.filter(card => connection.words.includes(card.word));
    const own = matches.filter(card => card.identity === team).map(card => card.word);
    if (!own.length) continue;
    candidates.push({
      clue, count: own.length, targets: own,
      risks: matches.filter(card => card.identity !== team).map(card => ({ word: card.word, identity: card.identity }))
    });
  }
  const safe = candidates.filter(candidate => !candidate.risks.length);
  const masks = safe.map(candidate => targets.reduce((mask, card, index) =>
    candidate.targets.includes(card.word) ? mask | (1 << index) : mask, 0));
  const coverable = masks.reduce((all, mask) => all | mask, 0);
  // At most nine agents: exhaustively find the fewest tagged clues for the
  // coverable subset. This is not a model of every association humans may see.
  const plans = new Map<number, number[]>([[0, []]]);
  for (let mask = 0; mask <= coverable; mask++) {
    const path = plans.get(mask);
    if (!path) continue;
    for (let index = 0; index < safe.length; index++) {
      const next = mask | masks[index];
      if (next === mask) continue;
      const existing = plans.get(next);
      if (!existing || path.length + 1 < existing.length) plans.set(next, [...path, index]);
    }
  }
  const covered = new Set<string>();
  const selectedPlan = plans.get(coverable);
  if (!selectedPlan) throw new Error("Could not construct a clue plan for the coverable targets.");
  const plan = selectedPlan.map(index => {
    const candidate = safe[index];
    const words = candidate.targets.filter(word => !covered.has(word));
    words.forEach(word => covered.add(word));
    return { ...candidate, targets: words, count: words.length };
  });
  const riskScore = (candidate: ClueSuggestion): number =>
    candidate.risks.reduce((score, risk) => score + (risk.identity === "assassin" ? 100 : risk.identity === "neutral" ? 2 : 4), 0);
  const alternatives = candidates.filter(candidate => candidate.risks.length > 0 && candidate.targets.length >= 2)
    .sort((a, b) => riskScore(a) - riskScore(b) || b.targets.length - a.targets.length).slice(0, 3);
  return {
    plan, alternatives, uncovered: targets.filter(card => !covered.has(card.word)).map(card => card.word),
    targetCount: targets.length
  };
}
