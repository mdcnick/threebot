import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { LibraryResource } from "../lib/workspaceLinks";
import { optionalView } from "./optionalView";
import { Modal } from "./ui";

/** Message scope for an immutable workspace snapshot. Absent for Library and file browser (live files). */
export type ViewerImageSnapshot = { workspaceRoot: string; threadId: string; itemId: string };
/** One image the viewer can show: a signed T3 resource (or message-scoped snapshot) or a remote https URL. */
export type ViewerImage = { scopeThreadId?: string; key: string; alt: string; resource?: LibraryResource; download?: LibraryResource; src?: string; name?: string; snapshot?: ViewerImageSnapshot };

// Full-screen lightbox, zoom/pan gestures, and clipboard image encoding load only on first image open.
const LazyImageViewerModal = optionalView(() => import("./ImageViewerModal").then((module) => module.ImageViewerModal));

type Gallery = { register: (element: HTMLElement, image: ViewerImage) => () => void; open: (element: HTMLElement) => void };
const MessageImagesContext = createContext<Gallery | null>(null);

/** Groups the images of one chat message, in document order, so the viewer can move between them. */
export function MessageImages({ children }: { children: ReactNode }) {
  const parent = useContext(MessageImagesContext);
  const images = useRef(new Map<HTMLElement, ViewerImage>());
  const [open, setOpen] = useState<{ images: ViewerImage[]; index: number } | null>(null);
  const gallery = useMemo<Gallery>(() => ({
    register: (element, image) => { images.current.set(element, image); return () => { images.current.delete(element); }; },
    open: (element) => {
      const list = [...images.current].filter(([node]) => node.isConnected)
        .sort(([a], [b]) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
      setOpen({ images: list.map(([, image]) => image), index: Math.max(0, list.findIndex(([node]) => node === element)) });
    },
  }), []);
  if (parent) return children;
  return <MessageImagesContext value={gallery}>{children}{open && <ImageViewer images={open.images} initialIndex={open.index} onClose={() => setOpen(null)} />}</MessageImagesContext>;
}

/** Register a tappable image with its message's gallery (or show it alone when there is none). */
export function useOpenImage(image: ViewerImage | null) {
  const gallery = useContext(MessageImagesContext);
  // A state ref: the thumbnail may mount after the image is known (once its signed URL arrives).
  const [element, ref] = useState<HTMLElement | null>(null);
  const [alone, setAlone] = useState(false);
  const imageKey = image ? JSON.stringify(image) : null;
  const latest = useRef(image);
  latest.current = image;
  useEffect(() => {
    if (!gallery || !element || !latest.current) return;
    return gallery.register(element, latest.current);
  }, [gallery, element, imageKey]);
  const open = useCallback(() => {
    if (gallery && element) gallery.open(element); else setAlone(true);
  }, [gallery, element]);
  const viewer = alone && image ? <ImageViewer images={[image]} initialIndex={0} onClose={() => setAlone(false)} /> : null;
  return { ref, open, viewer };
}

/** Full-screen image viewer loaded lazily on first use. */
export function ImageViewer(props: { images: ViewerImage[]; initialIndex: number; onClose: () => void; scopeThreadId?: string | null }) {
  const title = props.images[Math.min(Math.max(props.initialIndex, 0), props.images.length - 1)]?.name ?? "Image";
  return (
    <LazyImageViewerModal
      {...props}
      failed={
        <Modal title={title} onClose={props.onClose}>
          <p role="alert" className="p-6 text-center text-[14px] text-muted">
            {navigator.onLine === false ? "You're offline. Reload to open this image once you're back online." : "Couldn't open this image. Try again in a moment."}
          </p>
        </Modal>
      }
    />
  );
}
