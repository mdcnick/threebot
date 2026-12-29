import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { WandSparkles } from "lucide-react";
import type { BotRole } from "../lib/botRoles";
import { AvatarPlayer } from "./avatarPlayer";
import { optionalView } from "./optionalView";
import { isObjectShape, legacyValidatorRevision, objectDefinition, safeDefinition, subscribeLegacyValidator } from "../lib/objectAvatars";
import { useApp } from "../store";
import { botColor, type AvatarState } from "../lib/character";
import type { AvatarMaterialName } from "../../../shared/avatar-material.mts";
import { PetdexAvatar, useReducedMotion } from "./PetdexAvatar";
import { playsAnimation } from "../../../shared/avatar-animation.mts";
import "./petdex-avatar.css";

export { SHAPE_NAMES, COLORS, botColor } from "../lib/character";
export type { AppAvatarState, AvatarState } from "../lib/character";

// The canvas/material object renderer loads on first object avatar; the body silhouette fills in until then.
const ObjectAvatar = optionalView(() => import("./ObjectAvatar").then((module) => module.ObjectAvatar));

/** The still underneath, the animation over it. A refused, missing or offline animation leaves the still showing. */
function MovingPicture({ picture, animation, size }: { picture: string; animation: string; size: number }) {
  const [failed, setFailed] = useState("");
  const reduced = useReducedMotion();
  const playing = playsAnimation({ animation, size, reduced, failed: failed === animation });
  return <>
    <img src={picture} width={size} height={size} alt="" className="size-full rounded-full object-cover" />
    {playing && <img src={animation} width={size} height={size} alt="" aria-hidden="true" className="absolute inset-0 size-full rounded-full object-cover" onError={() => setFailed(animation)} />}
  </>;
}

/** Re-renders once the 0.2 avatar validator loads, so a drawing only it accepts appears. */
export function useLegacyValidatorRevision() {
  return useSyncExternalStore(subscribeLegacyValidator, legacyValidatorRevision);
}

export function useObjectDefinition({ shape = "sphere", picture, petdex, definition }: { shape?: string; picture?: string | null; petdex?: string | null; definition?: unknown }, enabled = true) {
  useLegacyValidatorRevision();
  return useApp((s) => enabled && !picture && !petdex && isObjectShape(shape) ? safeDefinition(definition) ?? objectDefinition(shape, Object.values(s.bots)) ?? objectDefinition(shape, Object.values(s.historicalBots)) : null);
}

export function Avatar({
  shape = "sphere",
  color = "teal",
  material,
  size = 32,
  state = "idle",
  role,
  className,
  picture,
  petdex,
  animation,
  definition,
  still = false,
}: {
  shape?: string;
  color?: string;
  material?: AvatarMaterialName;
  size?: number;
  state?: AvatarState;
  role?: BotRole | null;
  className?: string;
  picture?: string | null;
  petdex?: string | null;
  /** The animated WebP the still was cropped from; it plays in place of the still wherever the avatar is big enough. */
  animation?: string | null;
  /** A look that isn't saved on a Bot yet, such as an import being previewed. */
  definition?: unknown;
  still?: boolean;
}) {
  const object = useObjectDefinition({ shape, picture, petdex, definition });
  const svg = useRef<SVGSVGElement>(null);
  const player = useRef<AvatarPlayer | null>(null);
  // An object nobody can resolve, such as one a Bot wrote badly, falls back to the ball.
  const engineShape = isObjectShape(shape) ? "ball" : shape;
  const props = { shape: engineShape, fill: botColor(color), size, state, still };
  const latest = useRef(props);
  latest.current = props;

  useLayoutEffect(() => {
    if (!svg.current || object) return;
    const p = new AvatarPlayer(svg.current, latest.current);
    player.current = p;
    return () => {
      p.destroy();
      player.current = null;
    };
  }, [picture, petdex, !object]);

  useLayoutEffect(() => {
    player.current?.update({ shape: engineShape, fill: botColor(color), size, state, still });
  }, [engineShape, color, size, state, picture, still]);

  const silhouette = object ? (
    <svg viewBox="0 0 100 100" className="block size-full" aria-hidden="true">
      <path d={object.body.path} style={{ fill: botColor(color) }} />
    </svg>
  ) : null;

  return (
    <span className={clsx("relative inline-block shrink-0", className)} style={{ width: size, height: size }} data-avatar-state={state}>
      {petdex ? <PetdexAvatar sheet={petdex} picture={picture} state={state} size={size} still={still} /> : picture && animation && !still ? <MovingPicture picture={picture} animation={animation} size={size} /> : picture ? <img src={picture} width={size} height={size} alt="" className="size-full rounded-full object-cover" /> : object ? <ObjectAvatar key={object.id} definition={object} color={color} size={size} state={state} material={material} still={still} loading={silhouette} failed={silhouette} /> : <svg ref={svg} width={size} height={size} className="overflow-visible" aria-hidden="true" />}
      {role && (
        <span
          role="img"
          title={role}
          aria-label={role}
          data-role={role}
          className="avatar-role-badge absolute -right-0.5 -bottom-0.5 grid place-items-center rounded-full bg-pill text-pill-fg ring-2 ring-[var(--bg-sidebar)]"
          style={{ width: Math.max(12, size * 0.32), height: Math.max(12, size * 0.32), fontSize: Math.max(7, size * 0.2) }}
        >
          {role === "Main Bot" ? "★" : <WandSparkles aria-hidden="true" size={Math.max(9, size * 0.2)} />}
        </span>
      )}
    </span>
  );
}

export function GroupAvatar({ members, size = 32 }: { members: { slug?: string; shape: string; color: string; avatarImage?: string | null; avatarPetdex?: string | null; avatarAnimation?: string | null }[]; size?: number }) {
  const visible = members.slice(0, 3);
  const count = members.length - visible.length;
  // Two members read best side by side; three form a triangle; a bigger room keeps the triangle
  // and shows how many members are not drawn instead of pretending there are only three.
  const two = members.length === 2;
  const one = members.length === 1;
  const spot = two ? size * 0.62 : size * 0.56;
  const spots = two
    ? [{ left: size * 0.02, top: size * 0.19 }, { left: size * 0.36, top: size * 0.19 }]
    : [{ left: size * 0.22, top: 0 }, { left: 0, top: size * 0.44 }, { left: size * 0.44, top: size * 0.44 }];
  return (
    <span className="relative inline-block shrink-0" style={{ width: size, height: size }} aria-hidden="true">
      {one ? (
        <span className="absolute" style={{ left: size * 0.1, top: size * 0.1 }}>
          <Avatar shape={visible[0].shape} color={visible[0].color} picture={visible[0].avatarImage} petdex={visible[0].avatarPetdex} animation={visible[0].avatarAnimation} size={size * 0.8} />
        </span>
      ) : visible.map((member, index) => (
        <span key={member.slug ?? index} className="absolute" style={spots[index]}>
          <Avatar shape={member.shape} color={member.color} picture={member.avatarImage} petdex={member.avatarPetdex} animation={member.avatarAnimation} size={spot} />
        </span>
      ))}
      {count > 0 && (
        <span
          className="absolute grid place-items-center rounded-full border border-line bg-elevated font-medium text-fg"
          style={{ right: 0, bottom: 0, width: size * 0.42, height: size * 0.42, fontSize: Math.max(8, size * 0.2) }}
        >
          +{count}
        </span>
      )}
    </span>
  );
}
