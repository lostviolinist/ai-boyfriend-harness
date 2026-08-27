import { useCallback, useEffect, useState } from "react";

type Memory = { id: string; kind: string; text: string; salience: number; status: string; updatedAt: string };
type Message = { id: string; direction: "incoming" | "outgoing"; text: string; sentAt: string };
type Dashboard = { installation: { status: string; timezone: string }; activeMemoryCount: number; messageCount: number; dailySpendUsd: number };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  if (!response.ok) throw new Error("That didn’t work. Please try again.");
  return response.json() as Promise<T>;
}

export function App() {
  const [dashboard, setDashboard] = useState<Dashboard>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [tab, setTab] = useState<"home" | "memories" | "privacy">("home");
  const [notice, setNotice] = useState("");

  const refresh = useCallback(async () => {
    const [nextDashboard, nextMessages, nextMemories] = await Promise.all([
      api<Dashboard>("/api/dashboard"), api<Message[]>("/api/messages"), api<Memory[]>("/api/memories"),
    ]);
    setDashboard(nextDashboard); setMessages(nextMessages); setMemories(nextMemories);
  }, []);
  useEffect(() => { void refresh().catch((error: Error) => setNotice(error.message)); }, [refresh]);

  const pause = async () => {
    const endpoint = dashboard?.installation.status === "active" ? "pause" : "resume";
    await api(`/api/${endpoint}`, { method: "POST" }); await refresh();
  };
  const rate = async (messageId: string, rating: string) => {
    await api(`/api/messages/${messageId}/feedback`, { method: "POST", body: JSON.stringify({ rating }) });
    setNotice("Saved — that helps shape what feels right.");
  };

  return <main>
    <header><div><span className="eyebrow">PRIVATE COMPANION ROOM</span><h1>{dashboard?.installation.status === "active" ? "He’s here." : "A quiet room."}</h1></div><span className={`status ${dashboard?.installation.status}`}>{dashboard?.installation.status ?? "connecting"}</span></header>
    <nav>{(["home", "memories", "privacy"] as const).map((item) => <button className={tab === item ? "selected" : ""} onClick={() => setTab(item)} key={item}>{item}</button>)}</nav>
    {notice && <div className="notice" onClick={() => setNotice("")}>{notice}</div>}

    {tab === "home" && <section>
      <div className="hero card"><p className="soft">A small place to see how the relationship is growing—without turning it into a spreadsheet.</p><button className="primary" onClick={() => void pause()}>{dashboard?.installation.status === "active" ? "Pause companion" : "Welcome him back"}</button></div>
      <div className="stats"><div className="card"><strong>{dashboard?.activeMemoryCount ?? "—"}</strong><span>things remembered</span></div><div className="card"><strong>{dashboard?.messageCount ?? "—"}</strong><span>messages together</span></div><div className="card"><strong>${dashboard?.dailySpendUsd?.toFixed(2) ?? "—"}</strong><span>spent today</span></div></div>
      <h2>Recent moments</h2><div className="conversation">{messages.slice(-12).map((message) => <article className={message.direction} key={message.id}><small>{message.direction === "incoming" ? "You" : "Him"} · {new Date(message.sentAt).toLocaleString()}</small><p>{message.text}</p>{message.direction === "outgoing" && <div className="ratings">{["delightful", "irrelevant", "repetitive", "intrusive"].map((rating) => <button onClick={() => void rate(message.id, rating)} key={rating}>{rating}</button>)}</div>}</article>)}</div>
    </section>}

    {tab === "memories" && <section><h2>What he remembers</h2><p className="soft">You can quietly correct, suppress, or permanently remove anything.</p><div className="memory-grid">{memories.map((memory) => <article className={`card memory ${memory.status}`} key={memory.id}><div><span className="pill">{memory.kind.replace("_", " ")}</span><span className="pill muted">{memory.status}</span></div><textarea defaultValue={memory.text} disabled={memory.status !== "active"} onBlur={(event) => { if (event.target.value !== memory.text) void api(`/api/memories/${memory.id}`, { method: "PUT", body: JSON.stringify({ text: event.target.value, salience: memory.salience }) }).then(refresh); }} /><div className="actions"><button disabled={memory.status !== "active"} onClick={() => void api(`/api/memories/${memory.id}/suppress`, { method: "POST" }).then(refresh)}>Forget & don’t relearn</button><button className="danger" onClick={() => { if (confirm("Permanently delete this memory?")) void api(`/api/memories/${memory.id}`, { method: "DELETE" }).then(refresh); }}>Delete</button></div></article>)}</div></section>}

    {tab === "privacy" && <section><h2>Your data, your call</h2><div className="card privacy"><p>Relationship content is encrypted before it reaches the database. This room is intended to be reachable only inside your private Tailscale network.</p><a className="button" href="/api/export">Download my data</a><hr/><h3>Permanent deletion</h3><p className="soft">This removes messages, memories, relationship state, feedback, and model traces. Telegram credentials remain so you can onboard again.</p><button className="danger" onClick={() => { const value = prompt("Type DELETE MY RELATIONSHIP DATA to continue"); if (value) void api("/api/data", { method: "DELETE", headers: { "x-delete-confirmation": value } }).then(refresh); }}>Delete relationship data</button></div></section>}
    <footer>Only you, over your private network.</footer>
  </main>;
}
