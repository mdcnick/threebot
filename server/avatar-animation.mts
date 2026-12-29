import sharp from 'sharp';
import { MAX_AVATAR_ANIMATION_BYTES, readAvatarMedia, storeAvatarMedia } from './avatar-images.mts';
import { ANIMATION_MIN_SIZE } from '../shared/avatar-animation.mts';

/** What is kept, whatever the upload looked like: one 512px animated WebP, well under a phone's memory. */
export const ANIMATION_SIZE = 512;
export const ANIMATION_FRAMES = 100;
export const ANIMATION_MS = 10_000;
export const ANIMATION_BYTES = 2 * 1024 * 1024;
/** Below this the still is shown instead: an animation at 16px is noise. Shared with the renderer. */
export { ANIMATION_MIN_SIZE };

const animationPath = /^\/api\/bots\/[a-z0-9][a-z0-9-]{0,62}\/avatar\/([a-f0-9]{64})\.webp$/;
const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });
const unreadable = () => fail('That animation could not be loaded');

export function avatarAnimationFile(image: unknown) {
  const match = typeof image === 'string' && animationPath.exec(image);
  return match ? `.bot/avatar-images/${match[1]}.webp` : null;
}
export async function readAvatarAnimation(bot: { workspaceRoot: string }, image: unknown) {
  return await readAvatarMedia(bot, avatarAnimationFile(image));
}

/** The square the still was cropped to, in the uploaded file's own pixels, so both views line up. */
export type AnimationCrop = { left: number; top: number; size: number; sourceWidth: number; sourceHeight: number };
export function animationCrop(value: unknown): AnimationCrop | null {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unreadable();
  const { left, top, size, sourceWidth, sourceHeight } = value as Record<string, unknown>;
  if ([left, top, size, sourceWidth, sourceHeight].some((number) => typeof number !== 'number' || !Number.isFinite(number))) throw unreadable();
  const crop = { left, top, size, sourceWidth, sourceHeight } as AnimationCrop;
  if (crop.sourceWidth <= 0 || crop.sourceHeight <= 0 || crop.size <= 0 || crop.left < 0 || crop.top < 0) throw unreadable();
  return crop;
}

/** Signature and size first: a crafted file fails before sharp is asked to decode anything. */
async function uploadBytes(value: unknown) {
  if (typeof value !== 'string') throw unreadable();
  const match = /^data:image\/(gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  // A reference the gateway did not mint reads like any other refused avatar; a data URL of the wrong type says why.
  if (!match) throw /^data:image\//.test(value) ? fail('Only a GIF or WebP file can keep its animation') : unreadable();
  if (match[2].length > Math.ceil(MAX_AVATAR_ANIMATION_BYTES / 3) * 4) throw fail('Choose an animation smaller than 10 MB', 413);
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > MAX_AVATAR_ANIMATION_BYTES) throw fail('Choose an animation smaller than 10 MB', 413);
  if (!bytes.length || bytes.toString('base64') !== match[2]) throw unreadable();
  const format = match[1] as 'gif' | 'webp';
  const signature = format === 'gif'
    ? ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))
    : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!signature) throw unreadable();
  return { bytes, format };
}

/** Frames, duration and decoded pixels are read from metadata and checked before a single frame is decoded. */
async function bounds(bytes: Buffer, format: 'gif' | 'webp') {
  let meta;
  try { meta = await sharp(bytes, { failOn: 'warning', animated: true }).metadata(); }
  catch { throw unreadable(); }
  const pages = meta.pages ?? 1;
  const width = meta.width ?? 0, height = meta.pageHeight ?? meta.height ?? 0;
  if (meta.format !== format || !width || !height) throw unreadable();
  if (pages < 2) throw fail('That image is a still. Turn off Keep it moving to use it as a photo.');
  if (pages > ANIMATION_FRAMES) throw fail(`Keep an animation to ${ANIMATION_FRAMES} frames or fewer`, 413);
  // Frames are downscaled to 512, so a big frame is fine; thousands of decoded pixels are not.
  if (width > 1024 || height > 1024 || width * height * pages > 40_000_000) throw fail('That animation is too large to keep', 413);
  // A frame with no delay is shown for a frame's worth of time, as browsers do; the sum is what counts.
  const delays = meta.delay ?? [];
  const total = delays.length ? delays.reduce((sum, delay) => sum + (delay > 0 ? delay : 20), 0) : pages * 100;
  if (total > ANIMATION_MS) throw fail(`Keep an animation to ${ANIMATION_MS / 1000} seconds or less`, 413);
  return { width, height, pages };
}

/** The square to cut: the one the still was cropped to, or the middle of the frame when nothing was cropped. */
function view(size: { width: number; height: number }, crop: AnimationCrop | null) {
  const side = Math.min(size.width, size.height);
  if (!crop) {
    const width = Math.round(side);
    return { left: Math.round((size.width - width) / 2), top: Math.round((size.height - width) / 2), width, height: width };
  }
  // The still was made from the same file, so its pixels map straight onto this one.
  const scale = Math.min(size.width / crop.sourceWidth, size.height / crop.sourceHeight);
  const left = Math.min(Math.max(Math.round(crop.left * scale), 0), size.width - 1);
  const top = Math.min(Math.max(Math.round(crop.top * scale), 0), size.height - 1);
  const width = Math.max(1, Math.min(Math.round(crop.size * scale), size.width - left, size.height - top));
  return { left, top, width, height: width };
}

async function encode(bytes: Buffer, size: { width: number; height: number }, crop: AnimationCrop | null) {
  const cut = view(size, crop);
  // A noisy animation steps down in quality rather than being refused at the size a phone should keep.
  for (const quality of [70, 45, 25]) {
    const webp = await sharp(bytes, { animated: true, limitInputPixels: 40_000_000, failOn: 'warning' })
      .extract(cut).resize(ANIMATION_SIZE, ANIMATION_SIZE, { fit: 'cover' })
      .webp({ quality, effort: 4, loop: 0 }).toBuffer();
    if (webp.length <= ANIMATION_BYTES) return webp;
  }
  throw fail('That animation is too large to keep. Try a shorter or smaller one.', 413);
}

/** A GIF or animated WebP becomes the 512px WebP the app plays; anything else is refused. */
export async function decodeAvatarAnimation(value: unknown, cropValue?: unknown) {
  const crop = animationCrop(cropValue);
  const { bytes, format } = await uploadBytes(value);
  return await encode(bytes, await bounds(bytes, format), crop);
}

/** Only the gateway mints animation references, and the crop is not Bot data: it is spent here. */
export async function avatarAnimationPatch<T extends { avatarAnimation?: unknown; avatarCrop?: unknown; [key: string]: unknown }>(bot: { workspaceRoot: string; slug: string; avatarAnimation?: unknown; avatarImage?: unknown }, patch: T): Promise<T> {
  const { avatarCrop, ...clean } = patch;
  if (!Object.hasOwn(clean, 'avatarAnimation') || clean.avatarAnimation === bot.avatarAnimation) {
    // The animation is only kept over the still it was cut from.
    return !Object.hasOwn(clean, 'avatarImage') || clean.avatarImage === bot.avatarImage ? clean as T : { ...clean, avatarAnimation: null } as T;
  }
  if (clean.avatarAnimation === null) return { ...clean, avatarAnimation: null } as T;
  // A new animation always arrives with the still it was cut from, in the same save.
  if (typeof clean.avatarImage !== 'string') throw fail('An animated avatar needs its still picture');
  const bytes = await decodeAvatarAnimation(clean.avatarAnimation, avatarCrop);
  return { ...clean, avatarAnimation: await storeAvatarMedia(bot, 'webp', bytes) } as T;
}
