const response = await fetch(new URL("/", process.env.APP_URL), {
  redirect: "manual",
  signal: AbortSignal.timeout(3000),
});
if (response.status >= 400) process.exitCode = 1;
await response.body?.cancel();
