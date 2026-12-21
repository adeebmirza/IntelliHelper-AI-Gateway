export interface ThemeDefinition {
  id: string;
  label: string;
  description: string;
  cssFile: string;
}

export const themes: ThemeDefinition[] = [
  {
    id: "mono",
    label: "Mono Basic",
    description: "Pure black and white — foundational minimal UI",
    cssFile: "./mono.css",
  },
  {
    id: "aurora",
    label: "Cool Aurora",
    description: "Deep navy base with cyan-violet aurora accents",
    cssFile: "./aurora.css",
  },
  {
    id: "royal-blue",
    label: "Royal Blue",
    description: "Royal blue ink on a light cream ground",
    cssFile: "./royal-blue.css",
  },
  {
    id: "wine-red",
    label: "Wine Red",
    description: "Wine red ink on a light sand ground",
    cssFile: "./wine-red.css",
  },
  {
    id: "plum",
    label: "Plum",
    description: "Plum ink on a milk ground",
    cssFile: "./plum.css",
  },
  {
    id: "forest",
    label: "Forest",
    description: "Forest ink on a leaf ground",
    cssFile: "./forest.css",
  },
];

export type ThemeId = (typeof themes)[number]["id"];