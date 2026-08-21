export const GRID_WIDTH = 8;
export const GRID_HEIGHT = 6;

const CELL_TEXT = "⠀";

export function keyboardFromHex(hex) {
  const mask = BigInt(`0x${hex}`);
  return Array.from({ length: GRID_HEIGHT }, (_, row) =>
    Array.from({ length: GRID_WIDTH }, (_, column) => {
      const offset = BigInt(row * GRID_WIDTH + column);
      const dark = (mask & (1n << offset)) !== 0n;
      return {
        text: CELL_TEXT,
        callback_data: "pixel",
        ...(dark ? { style: "primary" } : {}),
      };
    }),
  );
}
