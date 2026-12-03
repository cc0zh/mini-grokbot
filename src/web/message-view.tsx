// Adapted from elie222/rakazo@903a9e3 apps/web/src/pages/shell/chat/message-view.tsx
// (Apache-2.0). Port its user/bot bubble and named-author branches for the
// local text-only transcript. Omit action rails, cards and external links.
import { memo } from "react";
import type { Bot } from "../contracts.js";
import { BotAvatar } from "./bot-avatar.js";
import { ChatMarkdown } from "./chat-markdown.js";

export const MessageView = memo(function MessageView({
  text,
  bot,
  streaming = false,
}: {
  text: string;
  bot?: Bot | undefined;
  streaming?: boolean;
}) {
  if (!bot) {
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
    <li className="min-w-0" data-author={bot.id} data-streaming={streaming || undefined}>
      <div
        className="mb-1.5 flex items-center gap-2 text-body-sm font-semibold tracking-tight"
        data-persona={bot.id}
        dir="auto"
      >
        <BotAvatar id={bot.id} />
        {bot.name}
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
