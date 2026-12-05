// Adapted from elie222/rakazo@903a9e3 apps/web/src/pages/shell/chat/message-view.tsx
// (Apache-2.0). Port its user/bot bubble and named-author branches for the
// local text-only transcript. Omit action rails, cards and external links.
import { type CSSProperties, memo } from "react";
import type { BotId, ThreadBot } from "../contracts/index.js";
import { BotAvatar, botColor } from "./bot-avatar.js";
import { ChatMarkdown } from "./chat-markdown.js";

export const MessageView = memo(function MessageView({
  text,
  botId,
  bot,
  streaming = false,
}: {
  text: string;
  botId?: BotId | undefined;
  bot?: ThreadBot | undefined;
  streaming?: boolean;
}) {
  if (!botId) {
    return (
      <li className="flex min-w-0 justify-end" data-author="user">
        <div
          className="min-w-0 max-w-[90%] rounded-2xl bg-chat-user px-4 py-3 text-body-lg wrap-anywhere whitespace-pre-wrap text-chat-user-foreground sm:max-w-[65%]"
          dir="auto"
        >
          <span className="sr-only">你：</span>
          {text}
        </div>
      </li>
    );
  }

  return (
    <li className="min-w-0" data-author={botId} data-streaming={streaming || undefined}>
      <div
        className="bot-byline mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-body-sm font-semibold tracking-tight"
        style={bot ? ({ "--bot-color": botColor[bot.color] } as CSSProperties) : undefined}
        dir="auto"
      >
        {bot ? <BotAvatar bot={bot} /> : null}
        <span className="min-w-0 wrap-anywhere">{bot?.name ?? "群组 Bot"}</span>
        {bot?.removed ? (
          <span className="rounded-full bg-muted px-2 py-0.5 text-caption font-normal text-muted-foreground">
            已移除
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 justify-start">
        <div
          className="min-w-0 max-w-[96%] rounded-2xl bg-muted px-4 py-3 text-body-lg text-foreground sm:max-w-[69%]"
          dir="auto"
        >
          <ChatMarkdown streaming={streaming}>{text}</ChatMarkdown>
        </div>
      </div>
    </li>
  );
});
