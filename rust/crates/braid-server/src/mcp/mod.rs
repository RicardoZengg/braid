//! Native stdio MCP server (`braid mcp`) with 14 standard tools + 3 Codex Apps tools.

/// Run the stdio MCP JSON-RPC 2.0 server until EOF.
pub fn run_stdio_mcp(args: &[String]) -> Result<i32, String> {
    let _ = args;
    Err("braid mcp is not yet implemented in this skeleton".into())
}
