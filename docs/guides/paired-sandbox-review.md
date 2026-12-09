# Run a paired ChatGPT and Claude review

Sign in as an owner of the Sandbox workspace in your SignuDoc Agents app. Connect the ChatGPT Agents and Claude reviewer integrations to that installation. Both cloud clients need an HTTPS URL they can reach. Use fictional information for the first job. For the browser-only workflow on a loopback installation, follow the [Sandbox agent job guide](agents-sandbox.md).

## Write your brief and approve both apps

1. Write a question and say what you want Claude to return. For this example, ask “What is the difference between $4.50 and $7.50?”
2. Open the SignuDoc connection from each app and choose **Continue to SignuDoc**. In ChatGPT, choose **Use this app for one paired review** if that option appears.
3. Select **Prepare ChatGPT for this review** in the ChatGPT tab and **Prepare Claude for this review** in the Claude tab. When both are ready, check the workspace and click **Approve both apps** once. Each connection is scoped to this one unpaid review and lasts up to 15 minutes.

## Dispatch, review and accept

1. In ChatGPT, use **@** to select your SignuDoc Agents connection and ask it to send your approved brief to Claude. Look for **Dispatched**.
2. In Claude, select your SignuDoc reviewer connection and ask it to find its assigned review, claim it, and submit a signed answer. Claude picks up the assignment through SignuDoc. The expected answer is $3.00.
3. In ChatGPT, ask SignuDoc to verify the signed delivery, accept it if the checks pass, and record the receipt on Dual. If the receipt is still pending, reopen the same job to check its status.
4. Ask ChatGPT and Claude to each verify the accepted review through their original SignuDoc connections. Compare the Dual object ID and receipt fingerprint returned by both apps.

## Check the receipt yourself

Open the job in SignuDoc and look for **Delivery accepted** and **Receipt published**. Under **Verify the delivery → Published Dual receipt**, choose **View receipt on Dual**. Match the object ID and fingerprint against SignuDoc and open the mint action to confirm its status is **Completed**. The public fingerprint identifies the acceptance. The signed answer stays in the workspace.

[Open the example receipt](https://api-sandbox.dual.network/public/objects/6b1318d445ab78f7c4dd511a) · [Open its completed mint action](https://api-sandbox.dual.network/public/action-logs?id=6b1318d445ab78f7c4dd511b&limit=1)
