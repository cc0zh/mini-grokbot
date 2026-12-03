// Adapted from elie222/rakazo@903a9e3 packages/chat-ui/src/markdown.web.tsx
// (Apache-2.0). Retain its memoized ReactMarkdown/remark-breaks rendering and
// streaming cursor. This workbench renders prose only, with no remote images,
// link prompts, embedded HTML, or application/tool blocks.
import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import "./chat-markdown.css";

const remarkPlugins = [remarkBreaks];

export const ChatMarkdown = memo(function ChatMarkdown({
  children,
  streaming = false,
}: {
  children: string;
  streaming?: boolean;
}) {
  return (
    <div className={streaming ? "rk-chat-markdown rk-chat-markdown-streaming" : "rk-chat-markdown"}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        skipHtml
        disallowedElements={["img", "a"]}
        unwrapDisallowed
      >
        {children}
      </ReactMarkdown>
      {streaming ? <span aria-hidden="true" className="rk-chat-markdown-cursor" /> : null}
    </div>
  );
});
