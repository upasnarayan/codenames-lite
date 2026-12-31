import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { CATEGORIES, isCategory, type CategoryId } from "../shared/categories.js";
import type { Action, Identity, RoomView, SessionResponse, Team } from "../shared/types.js";
import { isTheme, THEMES, type ThemeId } from "./theme.js";

class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function api<T>(path: string, input?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: input === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers: input === undefined ? {} : { "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input)
  });
  const result = await response.json();
  if (response.status === 401 && result.accessRequired) window.location.reload();
  if (!response.ok) throw new ApiError(result.error ?? "Request failed. Please try again.", response.status);
  return result as T;
}

const errorText = (error: unknown): string =>
  error instanceof ApiError ? error.message : "Could not connect. Check your connection and try again.";
const title = (team: Team): string => team === "red" ? "Team A" : "Team B";
const identityName = (identity: Identity | null): string => identity === "red" || identity === "blue"
  ? title(identity) : identity === "neutral" ? "Neutral" : identity === "assassin" ? "Assassin" : "Hidden";
const routeCode = (): string => /^\/room\/([A-Z2-9]{6})$/i.exec(window.location.pathname)?.[1].toUpperCase() ?? "";

function Rules() {
  return <details className="rules">
    <summary>How to play</summary>
    <div className="rules-content">
      <p>Play with at least four people. Each team needs a spymaster and a guesser.</p>
      <p><strong>Spymasters:</strong> Give one word and a number to connect your team's cards. Do not use an unrevealed board word. Only spymasters see the key.</p>
      <p><strong>Guessers:</strong> Select a card, then confirm. Your own agent lets you continue. A neutral card or the other team's agent ends your turn.</p>
      <p>You must guess once. After that, you can stop. You get the clue number plus one guesses. A clue of 0 allows unlimited guesses.</p>
      <p>Find all your agents to win. Reveal the assassin and your team loses. Use a voice call or talk in person; this app has no chat.</p>
      <p>Roles lock when a game starts. Agree on clue validity together; the app cannot judge a clue's meaning.</p>
      <p>Theme colors are local to your device. Team A and Team B labels stay the same for everyone.</p>
    </div>
  </details>;
}

export function App() {
  const [code, setCode] = useState(routeCode);
  const [room, setRoom] = useState<RoomView | null>(null);
  const [loading, setLoading] = useState(Boolean(code));
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [name, setName] = useState("");
  const [joinCode, setJoinCode] = useState(code);
  const [joinMode, setJoinMode] = useState(Boolean(code));
  const [category, setCategory] = useState<CategoryId>("everything");
  const [recoveryInput, setRecoveryInput] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [clueWord, setClueWord] = useState("");
  const [clueCount, setClueCount] = useState(1);
  const [selected, setSelected] = useState<number | null>(null);
  const [hostTarget, setHostTarget] = useState("");
  const [theme, setTheme] = useState<ThemeId>("green");
  const [passwordRequired, setPasswordRequired] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const board = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api<{ required: boolean }>("/api/access/status").then(status => setPasswordRequired(status.required))
      .catch(err => setError(errorText(err)));
  }, []);

  useLayoutEffect(() => {
    const element = board.current;
    const area = element?.closest(".play-area");
    if (!element || !area) return;
    const fit = () => {
      const top = element.getBoundingClientRect().top + window.scrollY;
      element.style.setProperty("--board-height", `${Math.max(240, window.innerHeight - top - 24)}px`);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(area);
    const main = element.closest("main");
    if (main) observer.observe(main);
    window.addEventListener("resize", fit);
    fit();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [room?.code, room?.phase]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("wordconn-theme");
      if (saved !== null) {
        if (isTheme(saved)) setTheme(saved);
        else setNotice("Saved theme not recognized. Using Green.");
      }
    } catch {
      setNotice("Your browser blocked theme storage. Theme changes will last until you reload.");
    }
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", getComputedStyle(document.body).backgroundColor);
  }, [theme]);

  const acceptRoom = useCallback((next: RoomView) => {
    setRoom(previous => !previous || previous.code !== next.code || next.revision >= previous.revision ? next : previous);
  }, []);

  useEffect(() => {
    const change = () => {
      setRoom(null);
      setCode(routeCode());
      setError("");
      setNotice("");
    };
    window.addEventListener("popstate", change);
    return () => window.removeEventListener("popstate", change);
  }, []);

  useEffect(() => {
    let active = true;
    setRecoveryCode("");
    if (!code) {
      setLoading(false);
      return;
    }
    try {
      setRecoveryCode(localStorage.getItem(`wordconn-recovery:${code}`) ?? "");
    } catch {
      setNotice("Browser storage is blocked. Copy your recovery code before leaving.");
    }
    setLoading(true);
    void api<SessionResponse>(`/api/rooms/${code}`).then(result => {
      if (active) acceptRoom(result.room);
    }).catch(err => {
      if (active && (!(err instanceof ApiError) || err.status !== 401)) setError(errorText(err));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [code, acceptRoom]);

  const playerId = room?.you;
  useEffect(() => {
    if (!code || !playerId) return;
    let stopped = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let attempt = 0;
    setConnected(false);
    function connect() {
      if (stopped) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(`${protocol}//${window.location.host}/ws?room=${code}`);
      socket.onopen = () => { attempt = 0; setConnected(true); };
      socket.onmessage = event => {
        const message = JSON.parse(event.data) as { type: string; room: RoomView };
        if (message.type === "state") acceptRoom(message.room);
      };
      socket.onclose = event => {
        if (stopped) return;
        setConnected(false);
        if (event.code === 4004) {
          setError("This room expired. Create a new room.");
          return;
        }
        timer = setTimeout(() => {
          void api<SessionResponse>(`/api/rooms/${code}`).then(result => {
            if (!stopped) {
              acceptRoom(result.room);
              connect();
            }
          }).catch(err => {
            if (stopped) return;
            if (err instanceof ApiError && [401, 404, 410].includes(err.status)) {
              setRoom(null);
              setError(err.message);
            } else {
              setError(errorText(err));
              timer = setTimeout(connect, 5000);
            }
          });
        }, Math.min(20_000, 1000 * 2 ** attempt++));
      };
      socket.onerror = () => { setConnected(false); };
    }
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      if (socket) {
        socket.onclose = null;
        if (socket.readyState === WebSocket.CONNECTING) {
          socket.onopen = () => socket?.close();
        } else {
          socket.close();
        }
      }
      setConnected(false);
    };
  }, [code, playerId, acceptRoom]);

  useEffect(() => {
    if (selected !== null) dialog.current?.showModal();
    else dialog.current?.close();
  }, [selected]);

  useEffect(() => {
    if (!room || room.phase !== "guess" || (selected !== null && room.cards[selected]?.revealed)) setSelected(null);
  }, [room, selected]);

  async function copy(value: string, message: string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(message);
    } catch {
      setError("Could not copy. Select and copy the text manually.");
    }
  }

  function navigate(nextCode: string) {
    window.history.pushState({}, "", nextCode ? `/room/${nextCode}` : "/");
    setCode(nextCode);
    setError("");
    setNotice("");
    setSelected(null);
    setHostTarget("");
  }

  async function enter(event: FormEvent, resume = false) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const target = (code || joinCode).trim().toUpperCase();
      if ((joinMode || code || resume) && !/^[A-Z2-9]{6}$/.test(target)) {
        throw new ApiError("Enter a 6-character room code.", 400);
      }
      const path = resume ? `/api/rooms/${target}/resume` :
        joinMode || code ? `/api/rooms/${target}/join` : "/api/rooms";
      const result = await api<SessionResponse>(path, resume ? { recoveryCode: recoveryInput.trim() } : { name, category });
      if (code !== result.room.code) navigate(result.room.code);
      acceptRoom(result.room);
      const recovery = result.recoveryCode ?? (resume ? recoveryInput.trim() : "");
      if (recovery) {
        setRecoveryCode(recovery);
        try {
          localStorage.setItem(`wordconn-recovery:${result.room.code}`, recovery);
        } catch {
          setNotice("Browser storage is blocked. Copy your recovery code before leaving.");
        }
      }
      setRecoveryInput("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function send(action: Action) {
    if (!room || busy || !connected) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<SessionResponse>(`/api/rooms/${room.code}/actions`, {
        revision: room.revision, action
      });
      acceptRoom(result.room);
      if (action.type === "clue") setClueWord("");
    } catch (err) {
      setError(errorText(err));
      if (err instanceof ApiError && err.status === 409) {
        try {
          acceptRoom((await api<SessionResponse>(`/api/rooms/${room.code}`)).room);
        } catch (refreshError) {
          setError(errorText(refreshError));
        }
      }
    } finally {
      setBusy(false);
      setSelected(null);
    }
  }

  const you = room?.players.find(p => p.id === room.you);
  const strategies = room?.strategy;
  const palette = THEMES.find(item => item.id === theme)!;
  const isHost = room?.hostId === room?.you;
  const active = Boolean(room && you?.team === room.turn);
  const canGuess = Boolean(room?.phase === "guess" && active && you?.role === "operative");
  const keyVisible = room?.phase === "finished" || you?.role === "spymaster";
  const disabled = busy || !connected;
  const ready = room && (["red", "blue"] as const).every(team =>
    room.players.some(p => p.team === team && p.role === "spymaster") &&
    room.players.some(p => p.team === team && p.role === "operative"));

  function roster(team: Team) {
    return <section className={`team-panel ${team}`} key={team} aria-label={`${title(team)} team`}>
      <div className="team-heading"><h2>{title(team)} <span className="team-color-name">{palette.teams[team]}</span></h2>
        <span>{room?.phase === "lobby" ? `${room.players.filter(p => p.team === team).length} players` :
          `${room?.remaining[team]} left`}</span></div>
      <ul className="players">
        {room?.players.filter(p => p.team === team).map(p => <li key={p.id}>
          <span className={`presence ${p.online ? "online" : ""}`} title={p.online ? "Online" : "Offline"} />
          <span className="player-name">{p.name}{p.id === room.you ? " (you)" : ""}</span>
          <span className="player-role">{p.role === "spymaster" ? "Spymaster" : "Guesser"}{p.id === room.hostId ? " · Host" : ""}</span>
        </li>)}
      </ul>
      {room?.phase === "lobby" && <div className="seat-buttons">
        <button className="secondary" disabled={disabled || (you?.team === team && you.role === "operative")}
          onClick={() => void send({ type: "seat", team, role: "operative" })}>Join as guesser</button>
        <button className="text-button" disabled={disabled || room.players.some(p => p.team === team && p.role === "spymaster")}
          onClick={() => void send({ type: "seat", team, role: "spymaster" })}>Be spymaster</button>
      </div>}
    </section>;
  }

  return <>
    <header className="site-header">
      <a className="brand" href="/" onClick={event => {
        event.preventDefault(); setRoom(null); navigate("");
      }} aria-label="WordConn home">
        <span className="brand-icon" aria-hidden="true"><i /><i /><i /><i /></span>
        <span>word<span className="brand-lite">conn</span></span>
      </a>
      <div className="header-actions">
        {passwordRequired && <button className="text-button" onClick={() => {
          void api("/api/access/logout", {}).then(() => window.location.assign("/")).catch(err => setError(errorText(err)));
        }}>Lock site</button>}
        <span className="header-label">A multiplayer word game</span>
        <label className="theme-picker" htmlFor="color-theme">Theme
          <select id="color-theme" value={theme} onChange={event => {
            const value = event.target.value;
            if (!isTheme(value)) return;
            setTheme(value);
            try {
              localStorage.setItem("wordconn-theme", value);
            } catch {
              setNotice("Could not save your theme. It will last until you reload.");
            }
          }}>
            {THEMES.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
          </select>
        </label>
      </div>
    </header>
    <main>
      {error && <div className="banner error" role="alert"><span>{error}</span>
        <button aria-label="Dismiss error" onClick={() => setError("")}>Dismiss</button></div>}
      {notice && <div className="banner notice" role="status"><span>{notice}</span>
        <button aria-label="Dismiss message" onClick={() => setNotice("")}>Dismiss</button></div>}

      {loading && !room ? <div className="loading" role="status">Loading room...</div> : !room ? <>
        <section className="home">
          <div className="home-intro">
            <span className="eyebrow">4+ players · Two teams</span>
            <h1>Give clues.<br />Find your words.</h1>
            <p>Create a room or join with a code. Play from any phone, tablet, or computer.</p>
            <div className="sample-cards" aria-hidden="true">
              <span className="sample red">MOON</span><span className="sample neutral">BRIDGE</span><span className="sample blue">WAVE</span>
            </div>
          </div>
          <section className="entry-panel" aria-label="Enter a game">
            <div className="entry-tabs">
              <button className={!joinMode && !code ? "selected" : ""} onClick={() => {
                setJoinMode(false); if (code) navigate(""); setError("");
              }}>Create room</button>
              <button className={joinMode || code ? "selected" : ""} onClick={() => setJoinMode(true)}>Join room</button>
            </div>
            <form onSubmit={event => void enter(event)}>
              <h2>{code ? `Join ${code}` : joinMode ? "Join a room" : "Create a room"}</h2>
              <label htmlFor="player-name">Your name</label>
              <input id="player-name" autoComplete="nickname" value={name} onChange={event => setName(event.target.value)}
                maxLength={24} required placeholder="Name" />
              {!joinMode && !code && <>
                <label htmlFor="create-category">Category</label>
                <select id="create-category" value={category} onChange={event => {
                  if (isCategory(event.target.value)) setCategory(event.target.value);
                }}>
                  {CATEGORIES.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
                </select>
                <p className="small muted category-description">{CATEGORIES.find(item => item.id === category)?.description}</p>
              </>}
              {(joinMode || code) && <>
                <label htmlFor="room-code">Room code</label>
                <input id="room-code" className="code-input" value={code || joinCode} readOnly={Boolean(code)}
                  onChange={event => setJoinCode(event.target.value.toUpperCase())} maxLength={6} required placeholder="ABC234" autoCapitalize="characters" />
              </>}
              <button className="primary full" disabled={busy}>{busy ? "Please wait..." : joinMode || code ? "Join room" : "Create room"}</button>
            </form>
            <p className="small muted">No account needed. Rooms expire after 24 hours without game actions.</p>
            {(joinMode || code) && <details className="recovery-entry">
              <summary>Resume a seat on another device</summary>
              <form onSubmit={event => void enter(event, true)}>
                <label htmlFor="recovery-input">Private recovery code</label>
                <input id="recovery-input" type="password" autoComplete="off" value={recoveryInput}
                  onChange={event => setRecoveryInput(event.target.value)} required />
                <button className="secondary full" disabled={busy}>Resume seat</button>
              </form>
            </details>}
          </section>
        </section>
        <Rules />
      </> : <>
        <div className="room-heading">
          <div><span className="eyebrow">{room.phase === "lobby" ? "Lobby" : "Game room"}</span>
            <h1 className="room-code">{room.code}</h1></div>
          <div className="room-tools">
            <span className={`connection ${connected ? "connected" : ""}`} role="status">{connected ? "Connected" : "Reconnecting..."}</span>
            <button className="secondary" onClick={() => void copy(`${location.origin}/room/${room.code}`, "Room link copied.")}>Copy invite link</button>
            <button className="text-button" onClick={() => { setRoom(null); navigate(""); }}>Leave</button>
          </div>
        </div>

        {room.phase === "lobby" ? <>
          <section className="category-panel">
            <label htmlFor="lobby-category">Category</label>
            <select id="lobby-category" value={room.category} disabled={!isHost || disabled} onChange={event => {
              if (isCategory(event.target.value)) void send({ type: "category", category: event.target.value });
            }}>
              {CATEGORIES.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
            </select>
            <p className="small muted">{CATEGORIES.find(item => item.id === room.category)?.description}{!isHost ? " The host can change this." : ""}</p>
          </section>
          <section className="lobby-intro"><h2>Choose a team and role</h2>
            <p>Each team needs one spymaster and at least one guesser.</p></section>
          <div className="lobby-teams">{roster("red")}{roster("blue")}</div>
          <section className="lobby-bottom">
            <div><h3>Not on a team</h3>
              <p>{room.players.filter(p => !p.team).map(p => `${p.name}${p.id === room.you ? " (you)" : ""}`).join(", ") || "Everyone has a team."}</p>
              {you?.team && <button className="text-button" disabled={disabled}
                onClick={() => void send({ type: "seat", team: null, role: "operative" })}>Switch to spectator</button>}
            </div>
            <div className="start-area">
              {isHost ? <button className="primary" disabled={disabled || !ready}
                onClick={() => void send({ type: "start" })}>Start game</button> : <p>Waiting for the host to start.</p>}
              {!ready && <span className="small muted">Both teams need a spymaster and a guesser.</span>}
            </div>
          </section>
        </> : <div className="game-layout">
          <section className="play-area" aria-label="Game board">
            <p className="category-label">Category: {CATEGORIES.find(item => item.id === room.category)?.name}</p>
            <div className="scoreboard">
              {(["red", "blue"] as const).map(team => <div key={team}
                className={`score ${team} ${room.turn === team && room.phase !== "finished" ? "current" : ""}`}>
                <span>{title(team)}{room.turn === team && room.phase !== "finished" ? " · Playing" : ""}</span>
                <strong>{room.remaining[team]} <small>left</small></strong>
              </div>)}
            </div>
            <section className={`turn-panel ${room.phase === "finished" ? room.winner : room.turn}`} aria-live="polite">
              {room.phase === "finished" ? <>
                <h2>{room.winner && title(room.winner)} wins</h2>
                <p>{room.winReason}</p>
                {isHost ? <button className="primary" disabled={disabled}
                  onClick={() => void send({ type: "rematch" })}>Back to lobby</button> : <p>Waiting for the host to start a rematch.</p>}
              </> : room.phase === "clue" ? <>
                <h2>{title(room.turn)}: give a clue</h2>
                {active && you?.role === "spymaster" ? <form className="clue-form" onSubmit={event => {
                  event.preventDefault(); void send({ type: "clue", word: clueWord, count: clueCount });
                }}>
                  <label className="clue-word">Clue
                    <input value={clueWord} onChange={event => setClueWord(event.target.value)} maxLength={32}
                      required placeholder="One word" autoComplete="off" disabled={disabled} /></label>
                  <label>Number<select value={clueCount} onChange={event => setClueCount(Number(event.target.value))} disabled={disabled}>
                    {Array.from({ length: 10 }, (_, n) => <option key={n} value={n}>{n === 0 ? "0 (unlimited)" : n}</option>)}
                  </select></label>
                  <button className="primary" disabled={disabled}>Send clue</button>
                </form> : <p>Waiting for the {title(room.turn)} spymaster.</p>}
              </> : <>
                <span className="eyebrow">{title(room.turn)}'s clue</span>
                <div className="current-clue"><strong>{room.clue?.word}</strong><span>{room.clue?.count}</span></div>
                <div className="guess-controls">
                  <p>{room.clue?.count === 0 ? "Unlimited guesses" : `${room.guessesLeft} guesses left`}
                    {canGuess ? " · Select a card to guess." : ""}</p>
                  {canGuess && <button className="secondary" disabled={disabled || room.guessesMade === 0}
                    onClick={() => void send({ type: "end-turn" })}>End turn</button>}
                </div>
              </>}
            </section>
            {you?.role === "spymaster" && room.phase !== "finished" &&
              <p className="key-notice">Spymaster view: keep this screen private.</p>}
            {!you?.team && room.phase !== "finished" &&
              <p className="key-notice">You are spectating. You can choose a team in the next lobby.</p>}
            <div ref={board} className={`board ${keyVisible ? "key-visible" : ""}`}>
              {room.cards.map((card, index) => <button key={`${index}-${card.word}`}
                className={`word-card ${card.identity ?? "hidden-card"} ${card.revealed ? "revealed" : ""} ${selected === index ? "selected" : ""}`}
                disabled={!canGuess || disabled || card.revealed}
                onClick={() => setSelected(index)}
                aria-label={`${card.word}${card.identity ? `, ${identityName(card.identity)}` : ""}${card.revealed ? ", revealed" : ""}`}>
                <span className="card-inner" aria-hidden="true">
                  <span className="card-face card-front">
                    <span className="card-kind">{keyVisible && card.identity ? identityName(card.identity).toUpperCase() : ""}</span>
                    <span className="card-word">{card.word}</span>
                    <span className="card-mark">{String(index + 1).padStart(2, "0")}</span>
                  </span>
                  <span className="card-face card-back">
                    <span className="card-kind">{card.identity ? identityName(card.identity).toUpperCase() : ""}</span>
                    <span className="card-word">{card.word}</span>
                    <span className="card-mark">Revealed</span>
                  </span>
                </span>
              </button>)}
            </div>
            {room.phase === "finished" && strategies && <section className="strategy-review">
              <h2>Best win strategy</h2>
              <p className="small muted">Clue review from the starting board, using the connections saved when it was generated. These are the shortest plans found in those groups, not guaranteed best clues. Players may see other associations.</p>
              <div className="strategy-teams">{(["red", "blue"] as const).map(team => {
                const strategy = strategies[team];
                return <section className={`strategy-team ${team}`} key={team}>
                  <h3>{title(team)}</h3>
                  <p className="small">{strategy.targetCount - strategy.uncovered.length} of {strategy.targetCount} agents covered without conflicting tags.</p>
                  {strategy.plan.length ? <ol>{strategy.plan.map((suggestion, index) => <li key={`${suggestion.clue}-${index}`}>
                    <strong>{suggestion.clue}, {suggestion.count}</strong>
                    <span>{suggestion.targets.join(", ")}</span>
                  </li>)}</ol> : <p className="small muted">No clue without conflicting tags was found.</p>}
                  {strategy.uncovered.length > 0 && <p className="small"><strong>Still needs clues:</strong> {strategy.uncovered.join(", ")}. No complete plan found in the current data.</p>}
                  {strategy.alternatives.length > 0 && <details>
                    <summary>Clues with risks</summary>
                    <ul>{strategy.alternatives.map(suggestion => <li key={suggestion.clue}>
                      <strong>{suggestion.clue}, {suggestion.count}</strong>
                      <span>Targets: {suggestion.targets.join(", ")}</span>
                      <span className="risk-note">Risk: {suggestion.risks.map(risk => `${risk.word} (${identityName(risk.identity)})`).join(", ")}</span>
                    </li>)}</ul>
                  </details>}
                </section>;
              })}</div>
              <details className="board-connections">
                <summary>Connections used to build this board</summary>
                <p className="small muted">These groups were chosen before colors were assigned. Some words connect more than one group.</p>
                <ul>{room.connections?.map(connection => <li key={connection.label}>
                  <strong>{connection.label}</strong>
                  <span>{connection.words.map(word => {
                    const card = room.cards.find(item => item.word === word);
                    return `${word} (${card ? identityName(card.identity) : "Unknown card"})`;
                  }).join(", ")}</span>
                </li>)}</ul>
              </details>
            </section>}
          </section>
          <aside className="game-sidebar">
            {roster("red")}{roster("blue")}
            <section className="game-log"><h2>Game log</h2>
              <ol role="log" aria-label="Game log">{room.log.slice(-20).map((entry, index) =>
                <li key={room.log.length - Math.min(room.log.length, 20) + index} className={entry.team ?? ""}>{entry.text}</li>)}</ol>
            </section>
          </aside>
        </div>}

        <div className="room-footer">
          <Rules />
          <details className="recovery-details"><summary>Your recovery code</summary>
            <p className="small">Use this with the room code to resume on another device. Keep it private; it gives access to your seat.</p>
            {recoveryCode ? <>
              <code className="recovery-code">{recoveryCode}</code>
              <button className="secondary" onClick={() => void copy(recoveryCode, "Recovery code copied.")}>Copy recovery code</button>
            </> : <p className="small">Not saved on this browser. Use the code from the device where you joined.</p>}
          </details>
          {isHost && <details className="host-details"><summary>Host controls</summary>
            <label htmlFor="new-host">Transfer host</label>
            <select id="new-host" value={hostTarget} onChange={event => setHostTarget(event.target.value)}>
              <option value="">Choose a player</option>
              {room.players.filter(p => p.id !== room.you).map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
            </select>
            <button className="secondary" disabled={disabled || !hostTarget}
              onClick={() => void send({ type: "host", playerId: hostTarget })}>Transfer host</button>
          </details>}
        </div>
      </>}
    </main>
    <footer className="site-footer">
      <span>WordConn · Multiplayer word game.</span>
      <a href="/wordnet-license.txt" target="_blank" rel="noopener noreferrer">Dictionary data: WordNet 3.0 · License</a>
    </footer>
    <dialog ref={dialog} onCancel={() => setSelected(null)} onClose={() => setSelected(null)} aria-labelledby="confirm-title">
      <h2 id="confirm-title">Reveal {selected !== null ? room?.cards[selected]?.word : ""}?</h2>
      <p>This guess cannot be undone.</p>
      <div className="dialog-actions">
        <button className="secondary" onClick={() => setSelected(null)}>Cancel</button>
        <button className="primary" disabled={disabled || !canGuess || selected === null}
          onClick={() => selected !== null && void send({ type: "guess", index: selected })}>Reveal card</button>
      </div>
    </dialog>
  </>;
}
