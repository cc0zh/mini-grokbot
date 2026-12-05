// Adapted from elie222/rakazo@903a9e3 packages/ui-web/src/{bot-avatar,group-avatar}.tsx
// and packages/core/src/avatars/{bot-avatar-shapes,bot-avatar-colors,group-avatar-layout}.ts
// (Apache-2.0). Keep shipped bodies, bar eyes, identity hash and roster layout;
// use contract colors, with no pictures or motion.
import { Users } from "lucide-react";
import type { Bot } from "../contracts/index.js";

export const botColor = {
  blue: "#329bff",
  teal: "#37c3ac",
  green: "#6ac768",
  orange: "#ffa63d",
  pink: "#e65396",
  purple: "#9b6bff",
} satisfies Record<Bot["color"], string>;

const shapes = [
  "M125.97 7.2Q114.27 -7.28 102.57 7.2L43.49 80.31C13.46 117.46 17.28 171.51 52.23 204.08C87.17 236.65 141.37 236.65 176.32 204.08C211.26 171.51 215.08 117.46 185.05 80.31Z", // teardrop
  "M217.73 153.04Q217.73 174 199.58 184.48L132.42 223.25Q114.27 233.73 96.12 223.25L28.96 184.48Q10.81 174 10.81 153.04L10.81 75.5Q10.81 54.54 28.96 44.06L96.12 5.29Q114.27 -5.19 132.42 5.29L199.58 44.06Q217.73 54.54 217.73 75.5Z", // hex
  "M228.541 114.228C228.541 130.133 225.184 145.994 218.738 160.534C212.674 174.217 203.904 186.669 193.065 196.988C155.933 232.34 99.497 238.596 55.5255 212.24C45.097 205.99 35.6851 198.072 27.7451 188.866C19.1926 178.953 12.3686 167.569 7.65781 155.351C2.60712 142.264 0 128.257 0 114.228C0 98.3219 3.35751 82.4611 9.80315 67.9215C15.8672 54.2382 24.6377 41.7862 35.4767 31.4668C72.6081 -3.88483 129.044 -10.1413 173.016 16.2153C183.444 22.4653 192.856 30.3829 200.796 39.5896C209.349 49.5018 216.173 60.8859 220.883 73.1037C225.934 86.1906 228.541 100.198 228.541 114.228Z", // blob
  "M74.27 40.27L154.27 40.27C195.14 40.27 228.27 73.4 228.27 114.27C228.27 155.14 195.14 188.27 154.27 188.27L74.27 188.27C33.4 188.27 0.27 155.14 0.27 114.27C0.27 73.4 33.4 40.27 74.27 40.27Z", // tablet
  "M77.26 42.06Q114.27 -22.05 151.28 42.06L216.15 154.43Q253.17 218.53 179.14 218.53L49.4 218.53Q-24.62 218.53 12.39 154.43Z", // wedge
];

function shippedHash(id: string) {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    hash = Math.imul(hash ^ id.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

type Mascot = Pick<Bot, "id" | "color">;
const center = 114.2705;

export function BotAvatar({ bot, size = 22 }: { bot: Mascot; size?: number }) {
  return (
    <svg
      viewBox="-15 -15 259 259"
      aria-hidden="true"
      className="rakazo-mascot-avatar overflow-visible select-none"
      style={{ width: size, height: size, flex: "none" }}
    >
      <path d={shapes[shippedHash(bot.id) % shapes.length]} fill={botColor[bot.color]} />
      <g fill="#0a0a0a">
        {[center - 22.5, center + 22.5].map((cx) => (
          <rect key={cx} x={cx - 7.5} y={center - 34} width={15} height={52} rx={7.5} />
        ))}
      </g>
    </svg>
  );
}

export function GroupAvatar({ members, size = 26 }: { members: readonly Mascot[]; size?: number }) {
  const [first, second] = members;
  if (!first)
    return <Users size={size} aria-hidden="true" className="shrink-0 text-muted-foreground" />;
  if (!second) return <BotAvatar bot={first} size={size} />;
  const diagonal = members.length === 2;
  const slots = diagonal
    ? ["start-0 top-0", "end-0 bottom-0"]
    : ["start-1/2 -translate-x-1/2 top-0", "start-0 bottom-0", "end-0 bottom-0"];
  const more = members.length > 3 ? members.length - 2 : 0;
  const miniSize = Math.round(size * (diagonal ? 0.65 : 0.54));
  return (
    <span
      aria-hidden="true"
      className="relative shrink-0 select-none"
      style={{ width: size, height: size }}
    >
      {members.slice(0, more ? 2 : 3).map((bot, index) => (
        <span key={bot.id} className={`absolute drop-shadow-sm ${slots[index]}`}>
          <BotAvatar bot={bot} size={miniSize} />
        </span>
      ))}
      {more ? (
        <span
          className="absolute end-0 bottom-0 grid place-items-center rounded-full border border-border bg-muted text-caption"
          style={{ width: miniSize, height: miniSize }}
        >
          +{more}
        </span>
      ) : null}
    </span>
  );
}
