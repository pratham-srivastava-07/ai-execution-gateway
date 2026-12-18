"use client";
import { useState } from "react";

// Shows a shell command with a Copy button that confirms for two seconds.
export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="cmd">
      <code>{command}</code>
      <button type="button" onClick={copy}>{copied ? "COPIED" : "COPY"}</button>
    </div>
  );
}
