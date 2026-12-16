// The same five stops colour the call button in styles/call-ribbon.scss.
// In Focus the middle stops move as each speaker takes a turn.
export const focusPalettes = {
  pi: {
    light: { stops: ["#128378", "#13825f", "#76a846", "#da9331", "#bd5e31"], halo: "rgba(78,180,126,0.13)" },
    dark: { stops: ["#56bca1", "#95ffdd", "#e1ffbd", "#ffd697", "#f78757"], halo: "rgba(60,201,158,0.12)" },
  },
  claude: {
    light: { stops: ["#a6422e", "#c85931", "#e08044", "#d69936", "#9f473b"], halo: "rgba(213,107,55,0.12)" },
    dark: { stops: ["#d96650", "#ff9263", "#ffcc92", "#ffe4b2", "#eb7963"], halo: "rgba(234,116,76,0.13)" },
  },
  chatgpt: {
    light: { stops: ["#253542", "#4d616e", "#95a3ab", "#75848b", "#3e5257"], halo: "rgba(90,110,128,0.1)" },
    dark: { stops: ["#8093a7", "#c5d3e2", "#f7f8f6", "#eae6dd", "#94a6ad"], halo: "rgba(175,193,210,0.1)" },
  },
} as const;

export type FocusHost = keyof typeof focusPalettes;
