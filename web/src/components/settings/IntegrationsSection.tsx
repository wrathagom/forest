import BbsSettings from "../BbsSettings";
import McpSettings from "../McpSettings";

// BbsSettings and McpSettings own their own fetch and save buttons, so nothing
// is held outside them and there is no unsaved-changes guard to install.
export default function IntegrationsSection() {
  return (
    <section>
      <h3>integrations</h3>
      <BbsSettings />
      <McpSettings />
    </section>
  );
}
