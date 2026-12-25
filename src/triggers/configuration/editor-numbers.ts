/** The form's numeric filters, read from their drafts. */
export function authoredCount(label: string, value: string): number | undefined {
  if (value.trim() === "") return undefined;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > 50) {
    throw new Error(`${label} must be a whole number from 1 to 50.`);
  }
  return count;
}

export function authoredItemNumber(label: string, value: string): number | undefined {
  if (value.trim() === "") return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${label} must be a positive whole number.`);
  }
  return number;
}
