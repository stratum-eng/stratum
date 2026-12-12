### Changed
- **The daily reviewer canary now goes through the operator's AI Gateway too.** With `REVIEW_AI_GATEWAY_ID` set, the evaluation health check's canary calls are routed through that gateway, tagged `stratum_source: canary`, as platform-paid review calls already were. Its logs, cost analytics and any spend limit on it now cover every platform-paid model call. Unset, nothing changes.
