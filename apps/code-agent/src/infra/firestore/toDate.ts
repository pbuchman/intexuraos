/**
 * Convert Firestore Timestamp or Date to JavaScript Date.
 * Handles both real Firestore Timestamp objects and plain Date objects from fake Firestore.
 * Uses duck typing to detect Timestamp objects (which have a toDate method).
 */
export function toDate(value: unknown): Date {
  if (value instanceof Date) {
    return value;
  }
  // Firestore Timestamps and mock objects with toDate method
  if (value !== null && typeof value === 'object' && 'toDate' in value) {
    const obj = value as { toDate: () => Date };
    return obj.toDate();
  }
  // Last resort: try to parse as date string
  return new Date(String(value));
}
