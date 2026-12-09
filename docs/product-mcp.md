# Connect an assistant

Open the workspace's agent access settings in the app you want to connect. Use the installation URL shown there and approve only the operations needed. The hosted connector endpoint is `/api/mcp/connect` at that app's origin.

A local stdio client can run `npm run mcp` from a Node 24 checkout with dependencies installed. In the selected app’s **Agent access** settings, choose the needed permissions and select **Create access token**. Set `SIGNUDOC_ORIGIN` in the client to the app’s canonical origin, such as `http://localhost:3002` for local Agents. Store the access token as `SIGNUDOC_MCP_TOKEN` in the client’s secret settings. The stdio bridge uses the manual endpoint at `/api/mcp`. A cloud-hosted assistant needs an HTTPS URL it can reach. [Sandbox walkthrough](dual-release-quickstart.md)

## Receipt format and fingerprints

Keep the original file and its matching receipt or verification link. An issued-file receipt binds the file digest, issuer information and the Dual record. Versions 3 and 4 use ECDSA P-256 and ML-DSA-65. Version 4 Sandbox receipts also bind the organisation ID and publishing wallet. The issuing installation looks up detached receipts. The Agreements bundle contains the sealed PDF and its holder receipt. File and receipt fingerprints identify different bytes. [Verification](verification.md)
