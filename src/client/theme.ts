export const THEMES = [
  { id: "green", name: "Green", teams: { red: "Red", blue: "Blue" } },
  { id: "blue", name: "Blue", teams: { red: "Amber", blue: "Rose" } },
  { id: "purple", name: "Purple", teams: { red: "Mint", blue: "Amber" } },
  { id: "rose", name: "Rose", teams: { red: "Sky", blue: "Sage" } },
  { id: "amber", name: "Amber", teams: { red: "Lavender", blue: "Cyan" } },
  { id: "teal", name: "Teal", teams: { red: "Coral", blue: "Lavender" } }
] as const;

export type ThemeId = typeof THEMES[number]["id"];

export function isTheme(value: unknown): value is ThemeId {
  return THEMES.some(theme => theme.id === value);
}
