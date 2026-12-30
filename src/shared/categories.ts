export const CATEGORIES = [
  { id: "everything", name: "Everything", description: "Words from every category." },
  { id: "general", name: "General Knowledge", description: "Everyday words and a mix of subjects." },
  { id: "history", name: "History", description: "People, places, objects, and events from the past." },
  { id: "geography", name: "Geography", description: "Countries, cities, landmarks, and landscapes." },
  { id: "science", name: "Science & Nature", description: "Animals, plants, space, weather, and science." },
  { id: "sports", name: "Sports", description: "Sports, equipment, venues, and competition." },
  { id: "arts", name: "Literature & Arts", description: "Books, art, theater, and mythology." },
  { id: "food", name: "Food & Drink", description: "Ingredients, dishes, drinks, and cooking." },
  { id: "screen", name: "Movies & TV", description: "Film, television, genres, and production." },
  { id: "music", name: "Music", description: "Instruments, genres, performers, and recording." },
  { id: "eras", name: "Decades & Eras", description: "Objects and culture from the 1980s to the 2000s." },
  { id: "games", name: "Games", description: "Video games, board games, and game mechanics." },
  { id: "tech", name: "Tech", description: "Computers, inventions, software, and the internet." }
] as const;

export type CategoryId = typeof CATEGORIES[number]["id"];

export function isCategory(value: unknown): value is CategoryId {
  return CATEGORIES.some(category => category.id === value);
}
