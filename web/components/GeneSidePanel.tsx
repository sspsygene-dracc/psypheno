import GeneInfoBox, { type LlmResult } from "@/components/GeneInfoBox";
import GeneSignificanceSummary, {
  type CombinedPvalues,
  type ContributingTable,
} from "@/components/GeneSignificanceSummary";
import OrthologNote from "@/components/OrthologNote";
import type { OrthologNotes } from "@/lib/orthologs";
import { ROLE, ROLE_PANEL } from "@/lib/palette";

export type GeneInfoData = {
  geneDescription: string | null;
  llmResult: LlmResult | null;
  combinedPvalues: CombinedPvalues | null;
  contributingTables: ContributingTable[];
  orthologNotes: OrthologNotes | null;
};

export default function GeneSidePanel({
  label,
  geneSymbol,
  info,
  assayTypeLabels,
  tone,
}: {
  label: "Perturbed" | "Target";
  geneSymbol: string;
  info: GeneInfoData | null;
  assayTypeLabels: Record<string, string>;
  tone: "perturbed" | "target";
}) {
  // Neutral panels: red / blue mean direction of effect, never gene role.
  // The role is a pill in the same style /regions uses for it.
  const role = tone === "perturbed" ? ROLE.perturbed : ROLE.measured;
  return (
    <div
      style={{
        marginBottom: 16,
        padding: "12px 14px",
        border: `1px solid ${ROLE_PANEL.border}`,
        background: ROLE_PANEL.background,
        borderRadius: 8,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          fontSize: 13,
          fontWeight: 600,
          color: "#1f2937",
          marginBottom: 8,
          textTransform: "uppercase",
          letterSpacing: "0.04em",
        }}
      >
        <span
          title={`Gene role: ${
            tone === "perturbed"
              ? "the gene a dataset knocked out / down, activated or mutated"
              : "the gene measured as a readout"
          }`}
          style={{
            ...role,
            borderRadius: 9999,
            padding: "0 8px",
            fontSize: 11,
            lineHeight: 1.6,
          }}
        >
          {label}
        </span>
        <span>gene: {geneSymbol}</span>
      </div>
      <OrthologNote
        notes={info?.orthologNotes}
        direction={tone === "perturbed" ? "perturbed" : "target"}
      />
      <GeneInfoBox
        geneDescription={info?.geneDescription ?? null}
        llmResult={info?.llmResult ?? null}
      />
      {info && info.combinedPvalues && (
        <GeneSignificanceSummary
          combinedPvalues={info.combinedPvalues}
          contributingTables={info.contributingTables}
          assayTypeLabels={assayTypeLabels}
        />
      )}
    </div>
  );
}
