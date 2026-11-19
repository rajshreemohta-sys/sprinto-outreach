const STEPS = ["Scrape", "Extract", "Qualify", "Find PoC", "Pain points", "Draft", "Send"];

/** 7-step tracker. Steps after a non-qualified verdict are shown as skipped. */
export default function Steps({ current, status, verdict, sent, onPlum }: { current: number; status: string; verdict: string | null; sent?: string | null; onPlum?: boolean }) {
  const stopAt = status === "done" && verdict && verdict !== "qualified" ? current : null;
  return (
    <div className={`steps ${onPlum ? "on-plum" : ""}`}>
      {STEPS.map((s, i) => {
        const n = i + 1;
        let cls = "";
        if (status === "error" && n === current) cls = "fail";
        else if (status === "done") cls = stopAt && n > stopAt ? "skip" : n === 7 && sent === "send_failed" ? "fail" : "done";
        else if (status === "running") cls = n < current ? "done" : n === current ? "active" : "";
        return (
          <div key={s} className={`step ${cls}`} title={s}>
            <div className="bar" />
            <div className="lbl">{n}. {s}</div>
          </div>
        );
      })}
    </div>
  );
}
