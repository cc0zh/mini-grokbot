// Adapted from elie222/rakazo@903a9e3 packages/ui-web/src/bot-avatar.tsx and
// group-avatar.tsx, and packages/core/src/avatars/{bot-avatar-shapes,avatar-shape}.ts
// (Apache-2.0). Keep the shipped bodies and bar eyes, with a fixed two-role lineup
// in place of configurable identities, external pictures and motion subscriptions.
import type { BotId } from "../contracts.js";

const VIEWBOX = "-15 -15 259 259";
const SHIPPED_BOT_AVATAR_CENTER = 114.2705;
const roles = {
  "chief-of-staff": {
    color: "#329bff",
    body: "M217.73 153.04Q217.73 174 199.58 184.48L132.42 223.25Q114.27 233.73 96.12 223.25L28.96 184.48Q10.81 174 10.81 153.04L10.81 75.5Q10.81 54.54 28.96 44.06L96.12 5.29Q114.27 -5.19 132.42 5.29L199.58 44.06Q217.73 54.54 217.73 75.5Z",
  },
  "briefing-analyst": {
    color: "#37c3ac",
    body: "M125.97 7.2Q114.27 -7.28 102.57 7.2L43.49 80.31C13.46 117.46 17.28 171.51 52.23 204.08C87.17 236.65 141.37 236.65 176.32 204.08C211.26 171.51 215.08 117.46 185.05 80.31Z",
  },
} satisfies Record<BotId, { color: string; body: string }>;

const eyes = {
  width: 15,
  height: 52,
  leftCx: SHIPPED_BOT_AVATAR_CENTER - 22.5,
  rightCx: SHIPPED_BOT_AVATAR_CENTER + 22.5,
  cy: SHIPPED_BOT_AVATAR_CENTER - 8,
};

export function BotAvatar({ id, size = 22 }: { id: BotId; size?: number }) {
  const { color, body } = roles[id as keyof typeof roles];
  return (
    <svg
      viewBox={VIEWBOX}
      aria-hidden="true"
      className="rakazo-mascot-avatar overflow-visible select-none"
      style={{ width: size, height: size, flex: "none" }}
    >
      <path d={body} fill={color} />
      <g fill="#0a0a0a">
        {[eyes.leftCx, eyes.rightCx].map((cx) => (
          <rect
            key={cx}
            x={cx - eyes.width / 2}
            y={eyes.cy - eyes.height / 2}
            width={eyes.width}
            height={eyes.height}
            rx={eyes.width / 2}
          />
        ))}
      </g>
    </svg>
  );
}

export function GroupAvatar({ size = 26 }: { size?: number }) {
  const miniSize = Math.round(size * 0.66);
  return (
    <span className="relative shrink-0 select-none" style={{ width: size, height: size }}>
      <span className="absolute start-0 top-0 drop-shadow-sm">
        <BotAvatar id="chief-of-staff" size={miniSize} />
      </span>
      <span className="absolute end-0 bottom-0 drop-shadow-sm">
        <BotAvatar id="briefing-analyst" size={miniSize} />
      </span>
    </span>
  );
}
