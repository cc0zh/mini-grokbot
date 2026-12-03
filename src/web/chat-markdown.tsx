// Adapted from elie222/rakazo@903a9e3 packages/chat-ui/src/markdown.web.tsx
// (Apache-2.0). Retain its memoized ReactMarkdown/remark-breaks rendering and
// streaming cursor. This workbench renders prose only, with no remote images,
// link prompts, embedded HTML, or application/tool blocks.
import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import "./chat-markdown.css";

const remarkPlugins = [remarkBreaks];
const components: Components = { img: ({ alt }) => <span>{alt || "[图片]"}</span> };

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
        components={components}
        disallowedElements={["a"]}
        unwrapDisallowed
      >
        {children}
      </ReactMarkdown>
      {streaming ? <span aria-hidden="true" className="rk-chat-markdown-cursor" /> : null}
    </div>
  );
});
