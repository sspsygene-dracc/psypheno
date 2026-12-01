import { FEEDBACK_EMAIL, FEEDBACK_MAILTO } from "@/lib/contact";
import { LINK, TEXT } from "@/lib/palette";

export default function Footer() {
  return (
    <footer
      style={{
        background: "#ffffff",
        borderTop: "1px solid #e5e7eb",
        padding: "24px 16px",
        marginTop: "auto",
        textAlign: "center",
        color: TEXT.muted,
      }}
    >
      <p style={{ margin: 0, fontSize: 14 }}>
        Questions, corrections or feedback:{" "}
        <a href={FEEDBACK_MAILTO} style={{ color: LINK.color }}>
          {FEEDBACK_EMAIL}
        </a>
      </p>
      <p style={{ margin: "6px 0 0", fontSize: 14 }}>
        © {new Date().getFullYear()} The SSPsyGene Project
      </p>
    </footer>
  );
}
