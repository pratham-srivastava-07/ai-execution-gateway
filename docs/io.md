Input / Output specifications 

1. Application Input 

User Input -> Agent Input -> Proposed Tool Call ->  Gateway (Middleware), which performs various checks. -> Tool ----------



2. Application Output 

Gateway Response -> Tool Call -> Agent Output -> User 

So the basic idea is to check registry, validate, and deterministcally decide if it's okay to give access of the tool to the LLM

lets say: 

User: Check order ORD-1042 and tell me its status.

Output from LLM / Agent :

{
  "name": "lookup_order",
  "arguments": {
    "orderId": "ORD-1042"
  }
}

Note: Agent has only proposed an action. It hasn't executed anything.

Agent -> Gateway

{
  "runId": "run-001",
  "callerRole": "user",
  "toolCall": {
    "name": "lookup_order",
    "arguments": {
      "orderId": "ORD-1042"
    }
  }
}

Gateway output:

{
  "ok": true,
  "toolName": "lookup_order",
  "status": "success",
  "data": {
    "orderId": "ORD-1042",
    "status": "shipped",
    "total": 2499
  },
  "traceId": "trace-001"
}

Now Agent -> LLM 

{
  "name": "lookup_order",
  "response": {
    "ok": true,
    "data": {
      "orderId": "ORD-1042",
      "status": "shipped",
      "total": 2499
    }
  }
}

Case A — Unknown tool
Rejected
{
  "name": "delete_customer",
  "arguments": {
    "customerId": "C-123"
  }
}


Gateway response:
{
  "ok": false,
  "status": "unknown_tool",
  "error": {
    "code": "UNKNOWN_TOOL",
    "message": "Tool is not registered."
  }
}



Case B — Invalid arguments
Rejected
{
  "name": "lookup_order",
  "arguments": {
    "orderId": 12345
  }
}


Expected schema requires a string, but Gemini supplied a number.

Gateway response:
{
  "ok": false,
  "status": "invalid_arguments",
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "orderId: Invalid input: expected string, received number"
  }
}



Case C — Approval-required action
Parked for approval
{
  "name": "issue_refund",
  "arguments": {
    "orderId": "ORD-1042",
    "reason": "Damaged product"
  }
}


Gateway response:
{
  "ok": false,
  "status": "pending_approval",
  "error": {
    "code": "PENDING_APPROVAL",
    "message": "Submitted for approval. The action has not been executed."
  },
  "approvalId": "approval-001"
}


The refund handler is not invoked. The model receives only {"ok": false, "error": {"message": "Submitted for approval. The action has not been executed."}}; the approvalId stays on the application side.

Application -> gateway.approve("approval-001", "admin"):
{
  "ok": true,
  "toolName": "issue_refund",
  "status": "success",
  "data": {
    "orderId": "ORD-1042",
    "amount": 2499,
    "reason": "Damaged product",
    "refunded": true,
    "simulated": true
  },
  "traceId": "trace-002",
  "approvalId": "approval-001"
}

A second approve, a reject, or an approve after the TTL returns approval_not_found, approval_rejected, or approval_expired, and the handler does not run.

Case D — Execution budget exhausted
Blocked
Suppose the run allows only three tool-call attempts. After three attempts, another call arrives.
{
  "ok": false,
  "status": "budget_exceeded",
  "error": {
    "code": "BUDGET_EXCEEDED",
    "message": "Maximum tool-call budget exhausted."
  }
}
