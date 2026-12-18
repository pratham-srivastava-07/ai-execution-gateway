"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { transcript } from "../data/transcript";

const COMMAND = "npm run demo";
const LINES = transcript.split("\n");

// 1. Colour a transcript line by what it is: a proposed call, a result status, or plain output.
function paint(line: string, i: number) {
  if (line.startsWith(">")) return <span key={i} className="p">{line}{"\n"}</span>;
  const status = /"status":"(\w+)"/.exec(line)?.[1];
  const cls = status === "success" ? "ok" : status === "pending_approval" ? "hold" : status ? "no" : "dim";
  return <span key={i} className={cls}>{line}{"\n"}</span>;
}

// Types the demo command, then prints its recorded output line by line once the terminal scrolls into view.
export function Terminal() {
  const [typed, setTyped] = useState(0);
  const [lines, setLines] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const play = useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setTyped(0);
    setLines(0);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) {
      setTyped(COMMAND.length);
      setLines(LINES.length);
      return;
    }
    for (let c = 1; c <= COMMAND.length; c++) timers.current.push(setTimeout(() => setTyped(c), 300 + c * 70));
    const start = 300 + COMMAND.length * 70 + 400;
    LINES.forEach((line, i) => {
      const pause = line.startsWith(">") ? 520 : 140;
      timers.current.push(setTimeout(() => setLines(i + 1), start + i * pause));
    });
  }, []);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          play();
          seen.disconnect();
        }
      },
      { threshold: 0.4 },
    );
    seen.observe(el);
    return () => {
      seen.disconnect();
      timers.current.forEach(clearTimeout);
    };
  }, [play]);

  useEffect(() => {
    pre.current?.scrollTo({ top: pre.current.scrollHeight });
  }, [lines]);

  return (
    <div className="term" ref={box}>
      <div className="term-bar">
        <i />
        <i />
        <i />
        <span>~/ai-execution-gateway · zsh</span>
        <button type="button" onClick={play}>
          ↻ replay
        </button>
      </div>
      <pre ref={pre}>
        <span className="ps">$ </span>
        {COMMAND.slice(0, typed)}
        {typed < COMMAND.length && <span className="caret" />}
        {"\n"}
        {LINES.slice(0, lines).map(paint)}
        {typed === COMMAND.length && lines < LINES.length && <span className="caret" />}
      </pre>
    </div>
  );
}
