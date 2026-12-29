import { useState, type ComponentProps, type ComponentType } from "react";
import { ChevronLeft } from "lucide-react";
import { useT } from "../i18n";
import { isStaleChunkError, reloadForUpdate } from "../lib/staleShell";
import { optionalView } from "./optionalView";
import { IconButton, Pill } from "./ui";
import type { Chat as ChatView } from "./Chat";
// The chat's stylesheets stay with the shell, in the order the chat imports them: threebot.css and the
// themes override them by coming later, which a stylesheet loaded with the chat would undo.
import "./Computer.css";
import "./PageCard.css";
import "./AudioFileCard.css";
import "./MarkdownCodeBlock.css";
import "./MermaidDiagram.css";
import "./projects.css";
import "./ChatMessageActions.css";
import "../mobile-chat.css";
import "./ChatActivity.css";
import "./SideChat.css";
import "./AnchoredPopover.css";
import "./Topics.css";

type ChatProps = ComponentProps<typeof ChatView>;

// The transcript, the composer and the Markdown parser are over half of the app's own code, and neither
// the Bot list nor the sign-in page needs them. The service worker installs this chunk with the shell
// (plugins/pwaPrecache.ts), so once installed it opens offline too.
let ready: ComponentType<ChatProps> | undefined;
let loading: Promise<ComponentType<ChatProps>> | undefined;
// A failed load is kept: retrying in place would load the chunk under a second URL, and views that import
// from it would then get a second copy with contexts of its own. The view below offers a reload instead.
const loadChat = () => loading ??= import("./Chat").then((module) => (ready = module.Chat));

/** Starts loading the chat; safe to call often. A failure shows where the chat would. */
export function preloadChat() {
  loadChat().catch(() => {});
}

const LoadedChat = optionalView<ChatProps>(() => loadChat().catch((error: unknown) => {
  // The chunk belongs to a build the gateway no longer has. Offline, a reload could lose the app itself.
  if (navigator.onLine !== false && isStaleChunkError(error) && reloadForUpdate()) return new Promise<never>(() => {});
  throw error;
}));

/** The chat's own background and Back button, so nothing moves when it arrives. */
function ChatPlaceholder({ onBack, failed = false }: { onBack?: () => void; failed?: boolean }) {
  const t = useT();
  return <section className="chat-view relative flex h-full min-w-0 flex-1 flex-col bg-chat" aria-busy={!failed}>
    {onBack && <header className="chat-header absolute inset-x-0 top-0 z-10 flex h-[52px] items-center px-3">
      <IconButton onClick={onBack} className="chat-back shrink-0" aria-label={t("common.back")}><ChevronLeft size={24} /></IconButton>
    </header>}
    {failed && <div role="alert" className="m-auto max-w-[240px] p-6 text-center text-[13.5px] text-muted">
      <p>{t("chat.needsConnection")}</p>
      <Pill className="mt-4" onClick={() => window.location.reload()}>{t("common.reload")}</Pill>
    </div>}
  </section>;
}

export function LazyChat(props: ChatProps) {
  // Once loaded, a chat renders in the same frame it opens in, with no placeholder. The choice is made
  // once per mount: switching component types would remount an open chat.
  const [View] = useState(() => ready);
  if (View) return <View {...props} />;
  return <LoadedChat {...props} loading={<ChatPlaceholder onBack={props.onBack} />} failed={<ChatPlaceholder onBack={props.onBack} failed />} />;
}
