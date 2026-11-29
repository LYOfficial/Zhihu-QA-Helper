import { createContext, useContext } from "react";

export type Theme = "paper" | "zhihu";

const STORAGE_KEY = "zhihu-qa-theme";

export function getTheme(): Theme {
  if (typeof window === "undefined") return "zhihu";
  return window.localStorage.getItem(STORAGE_KEY) === "paper" ? "paper" : "zhihu";
}

export function saveTheme(theme: Theme) {
  if (typeof window !== "undefined") window.localStorage.setItem(STORAGE_KEY, theme);
}


export const ThemeContext = createContext<Theme>("zhihu");

function modernLabel(modern: string, _paper: string) { return modern; }
function paperLabel(_modern: string, paper: string) { return paper; }

export function useThemeCopy() {
  return useContext(ThemeContext) === "paper" ? paperLabel : modernLabel;
}

export const paperPages: Record<string, string> = {
  "概览": "御案总览", "问题收件箱": "奏章房", "写作台": "御批案", "历史作答": "批答存档",
  "领域画像": "专长册", "资料来源": "典籍库", "活动统计": "奏事簿", "设置": "御案设置",
};
