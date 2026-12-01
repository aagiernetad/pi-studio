export type TaskPlan = { revision: number; steps: { text: string; status: "pending" | "active" | "completed" }[] };

export default function ConversationPlan({ plan }: { plan: TaskPlan }) {
  const complete = plan.steps.filter(step => step.status === "completed").length;
  const active = plan.steps.find(step => step.status === "active");
  const status = { pending: "待处理", active: "进行中", completed: "已完成" };
  return <details className="task-plan">
    <summary><strong>任务计划</strong><span>{complete} / {plan.steps.length}</span>{active && <span className="task-plan-current">{active.text}</span>}</summary>
    <ol aria-label="任务步骤">{plan.steps.map((step, index) => <li key={index} data-state={step.status}>
      <span className="task-plan-state" role="img" aria-label={status[step.status]} title={status[step.status]}>{step.status === "completed" ? "✓" : step.status === "active" ? "◉" : "○"}</span>
      <span>{step.text}</span>
    </li>)}</ol>
  </details>;
}
