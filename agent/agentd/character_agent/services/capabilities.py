"""What the chosen kernel can do in the app."""
from infra import plugins


def own_tools_in_chat(backend):
    """Whether the main chat gets the kernel's own tools: Pi's only while 「派发任务与定时任务」 is on."""
    return backend != "pi" or plugins.on("personal_agent")


def describe(config, selected=None, *, computer_use_ready=False, kernel_web=frozenset(), search_ready=False):
    """kernel_web: the chat kernel's own web tools ("search", "fetch"); search_ready: agentd's search backend is set."""
    backend = config["backend"]
    mode = config["web_access"]
    search_via = None if mode == "off" else "kernel" if "search" in kernel_web else "agentd"
    fetch_via = None if mode != "search_and_fetch" else "kernel" if "fetch" in kernel_web else "agentd"
    value = {
        "backend": backend,
        "discovered": selected is not None,
        "authenticated": bool(selected and selected.get("authenticated")),
        "entry_supported": bool(selected and selected.get("entry_supported")),
        "boundary_verified": bool(selected and selected.get("boundary_verified")),
        "tool_inventory_verified": None,
        "task_verified": None,
        "features": {
            # backend_required: agentd must search and has no backend.
            "web_access": {"implemented": True, "enabled": mode != "off", "mode": mode, "reason": None,
                "search_via": search_via, "fetch_via": fetch_via,
                "backend_required": search_via == "agentd" and not search_ready},
            "domain_tools": {"implemented": True, "reason": None},
            "automatic_memory_observation_proactive": {"implemented": True, "reason": None},
            "observation_briefs": {"implemented": True, "reason": "evidence_bound_daily_weekly_backend"},
            "goal_and_job_interaction": {"implemented": True, "reason": None},
            "persistent_reminder_tools": {"implemented": True, "reason": "explicit_user_instruction_and_versioned_receipts"},
            "embodied_response": {"implemented": True, "reason": "request_and_actor_receipt_separate"},
            "memory_write_and_journal": {"implemented": True, "reason": None},
            "native_shell": {"implemented": True, "enabled": True, "reason": "kernel_own_tools"},
            "clarification_and_approval": {"implemented": True, "enabled": config["interactive_tools"], "reason": "product_request_inbox"},
            "native_resume": {"implemented": False, "reason": "product_checkpoints_only"},
            "parallel_background_tasks": {"implemented": True, "reason": None},
            "native_computer_use": {"implemented": True, "via": "kernel_sub_run"} if computer_use_ready
                else {"implemented": False, "reason": "computer_route_unavailable"},
        },
    }
    if backend == "acp":
        value["features"]["native_shell"]["reason"] = "approval_cards"
        value["features"]["builtin_tools"] = {"implemented": True, "verified": False, "reason": "acp_agent_tools_unverified"}
    if backend == "pi":
        value["features"]["native_shell"] = {"implemented": True, "enabled": True,
            "reason": "approval_cards" if config["pi_tool_approval"] else "runs_without_approval"} \
            if own_tools_in_chat(backend) else {"implemented": True, "enabled": False, "reason": "tasks_plugin_off"}
    return value
