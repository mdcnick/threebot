/** Below this size — and whenever reduced motion is on — an animated avatar shows its still instead. */
export const ANIMATION_MIN_SIZE = 18;

/** Whether an animated avatar plays in this spot: big enough, motion allowed, and its bytes arrived. */
export function playsAnimation({ animation, size, reduced, failed }: { animation?: string | null; size: number; reduced: boolean; failed: boolean }) {
  return Boolean(animation) && !failed && !reduced && size >= ANIMATION_MIN_SIZE;
}
