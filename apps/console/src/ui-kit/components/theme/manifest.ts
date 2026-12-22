import { TEXT } from "../../../constants";

export interface ThemeDefinition {
  id: string;
  label: string;
  description: string;
  cssFile: string;
}

export const themes: ThemeDefinition[] = [
  {
    id: "mono",
    label: TEXT.uiKit.themeLabels.mono,
    description: TEXT.uiKit.themeDescriptions.mono,
    cssFile: "./mono.css",
  },
  {
    id: "aurora",
    label: TEXT.uiKit.themeLabels.aurora,
    description: TEXT.uiKit.themeDescriptions.aurora,
    cssFile: "./aurora.css",
  },
  {
    id: "royal-blue",
    label: TEXT.uiKit.themeLabels.royalBlue,
    description: TEXT.uiKit.themeDescriptions.royalBlue,
    cssFile: "./royal-blue.css",
  },
  {
    id: "wine-red",
    label: TEXT.uiKit.themeLabels.wineRed,
    description: TEXT.uiKit.themeDescriptions.wineRed,
    cssFile: "./wine-red.css",
  },
  {
    id: "plum",
    label: TEXT.uiKit.themeLabels.plum,
    description: TEXT.uiKit.themeDescriptions.plum,
    cssFile: "./plum.css",
  },
  {
    id: "forest",
    label: TEXT.uiKit.themeLabels.forest,
    description: TEXT.uiKit.themeDescriptions.forest,
    cssFile: "./forest.css",
  },
];

export type ThemeId = (typeof themes)[number]["id"];