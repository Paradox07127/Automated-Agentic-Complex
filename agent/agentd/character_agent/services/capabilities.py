"""Implementation facts, separate from discovery, login and real-task evidence."""
from character_agent.harness.registry import HARNESSES
from infra import plugins


def own_tools_in_chat(backend):
    """Whether the main chat gets the kernel's own tools: Pi's only while 「派发任务与定时任务」 is on."""
    return backend != "pi" or plugins.on("personal_agent")


def describe(config, selected=None, *, computer_use_ready=False, kernel_web=frozenset(), search_ready=False):
    """kernel_web: the chat kernel's own web tools ("search", "fetch"); search_ready: agentd's search backend is set."""
    backend = config["backend"]
    native = backend in HARNESSES
    mode = config.get("web_access", "off")
    search_via = None if mode == "off" else "kernel" if "search" in kernel_web else "agentd"
    fetch_via = None if mode != "search_and_fetch" else "kernel" if "fetch" in kernel_web else "agentd"
    value = {
        "backend": backend,
        "discovered": selected is not None,
        "authenticated": bool(selected and selected.get("authenticated")),
        "entry_supported": bool(selected and selected.get("entry_supported")),
        "boundary_verified": bool(selected and selected.get("boundary_verified")),
        # These are only known after an actual run, not after login/status.
        "tool_inventory_verified": None,
        "task_verified": None,
        "features": {
            # On a chat turn with the kernel's own tools, its web tools serve what they cover and agentd's web_search and
            # web_fetch the rest; restricted turns get agentd's. backend_required: agentd must search and has no backend.
            "web_access": {"implemented": native,
                "enabled": native and mode != "off",
                "mode": mode,
                "reason": None if native else "native_harness_required",
                "search_via": search_via, "fetch_via": fetch_via,
                "backend_required": search_via == "agentd" and not search_ready},
            "domain_tools": {"implemented": native, "reason": None if native else "native_harness_required"},
            "automatic_memory_observation_proactive": {"implemented": native, "reason": None if native else "native_harness_required"},
            "observation_briefs": {"implemented": native, "reason": "evidence_bound_daily_weekly_backend" if native else "native_harness_required"},
            "goal_and_job_interaction": {"implemented": native, "reason": None if native else "native_harness_required"},
            "persistent_reminder_tools": {"implemented": native, "reason": "explicit_user_instruction_and_versioned_receipts"},
            "embodied_response": {"implemented": native, "reason": "request_and_actor_receipt_separate"},
            "memory_write_and_journal": {"implemented": native, "reason": None if native else "native_harness_required"},
            # Every kernel runs its own shell and file tools in conversations, with their own MCP servers and Skills.
            "native_shell": {"implemented": native, "enabled": native, "reason": "kernel_own_tools"},
            "clarification_and_approval": {"implemented": native, "enabled": config.get("interactive_tools", True), "reason": "product_request_inbox"},
            "native_resume": {"implemented": False, "reason": "product_checkpoints_only"},
            "parallel_background_tasks": {"implemented": native, "reason": None if native else "native_harness_required"},
            "native_computer_use": {"implemented": True, "via": "kernel_sub_run"} if computer_use_ready
                else {"implemented": False, "reason": "computer_route_unavailable"},
        },
    }
    if backend == "acp":
        # The agent runs its own shell and editing tools; their permission requests go on approval cards.
        value["features"]["native_shell"] = {"implemented": True, "enabled": True, "reason": "approval_cards"}
        value["features"]["builtin_tools"] = {"implemented": True, "verified": False, "reason": "acp_agent_tools_unverified"}
    if backend == "pi":
        # Pi's own shell and file tools in the Workspace; pi_tool_approval puts bash, powershell, write and edit on cards.
        value["features"]["native_shell"] = {"implemented": True, "enabled": True,
            "reason": "approval_cards" if config.get("pi_tool_approval", True) else "runs_without_approval"} \
            if own_tools_in_chat(backend) else {"implemented": True, "enabled": False, "reason": "tasks_plugin_off"}
    return value
