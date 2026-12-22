import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

function CodeBlock({
  className,
  children,
}: {
  className?: string | undefined;
  children?: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const langMatch = /language-([^\s]+)/.exec(className ?? "");
  const lang = langMatch?.[1] ?? "";
  const raw = String(children ?? "").replace(/\n$/, "");

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Fallback for non-secure contexts
      const ta = document.createElement("textarea");
      ta.value = raw;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      } finally {
        ta.remove();
      }
    }
  };

  return (
    <div className="code-block" data-testid="code-block">
      <div className="code-head">
        <span className="code-lang">{lang || "text"}</span>
        <button
          type="button"
          className="code-copy-btn"
          onClick={() => void handleCopy()}
          data-testid="code-copy-btn"
        >
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre>
        <code className={className}>{raw}</code>
      </pre>
    </div>
  );
}

export function MarkdownBlock({ text, testId }: { text: string; testId?: string }) {
  return (
    <div className="md-body" data-testid={testId}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={{
          pre({ children }) {
            return <>{children}</>;
          },
          code({ className, children, node: _node, ...rest }) {
            const content = String(children ?? "");
            const isBlock = Boolean(className) || content.includes("\n");
            if (isBlock) {
              return <CodeBlock className={className}>{children}</CodeBlock>;
            }
            return (
              <code className="inline-code" {...rest}>
                {children}
              </code>
            );
          },
          a({ href, children, ...rest }) {
            return (
              <a href={href} target="_blank" rel="noreferrer noopener" {...rest}>
                {children}
              </a>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

export function DiffLines({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <pre className="diff-pre">
      {lines.map((line, i) => {
        let cls = "diff-line";
        if (line.startsWith("@@")) {
          cls += " hunk";
        } else if (line.startsWith("+") && !line.startsWith("+++")) {
          cls += " add";
        } else if (line.startsWith("-") && !line.startsWith("---")) {
          cls += " del";
        } else if (line.startsWith("diff ") || line.startsWith("+++") || line.startsWith("---")) {
          cls += " meta";
        }
        return (
          <div key={i} className={cls}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}
