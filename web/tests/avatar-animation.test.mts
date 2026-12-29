import assert from "node:assert/strict";
import { test } from "node:test";
import { ANIMATION_MIN_SIZE, playsAnimation } from "../../shared/avatar-animation.mts";

const animation = "/api/bots/alpha/avatar/" + "a".repeat(64) + ".webp";

test("an avatar plays its animation only where it has room and motion is welcome", () => {
  assert.equal(ANIMATION_MIN_SIZE, 18, "the small-size cut-off the issue approved");
  assert.equal(playsAnimation({ animation, size: 112, reduced: false, failed: false }), true);
  assert.equal(playsAnimation({ animation, size: 18, reduced: false, failed: false }), true);
  assert.equal(playsAnimation({ animation, size: 36, reduced: false, failed: false }), true);
});

test("a still is shown instead of the animation in each fallback case", () => {
  // Tiny avatars: a list row, a mention pill.
  assert.equal(playsAnimation({ animation, size: 17, reduced: false, failed: false }), false);
  assert.equal(playsAnimation({ animation, size: 14, reduced: false, failed: false }), false);
  // prefers-reduced-motion.
  assert.equal(playsAnimation({ animation, size: 112, reduced: true, failed: false }), false);
  // The bytes are missing offline, or the gateway refused them.
  assert.equal(playsAnimation({ animation, size: 112, reduced: false, failed: true }), false);
  // A photo, a drawn avatar, or a Petdex pet: there is nothing to play.
  assert.equal(playsAnimation({ animation: null, size: 112, reduced: false, failed: false }), false);
  assert.equal(playsAnimation({ size: 112, reduced: false, failed: false }), false);
});
