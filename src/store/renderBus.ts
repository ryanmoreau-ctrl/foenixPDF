import { create } from "zustand";

/** Bumping the tick forces every page canvas to re-render (e.g. after OCG layer toggles). */
export const useRenderBus = create<{ tick: number; bump: () => void }>((set) => ({
  tick: 0,
  bump: () => set((s) => ({ tick: s.tick + 1 })),
}));
