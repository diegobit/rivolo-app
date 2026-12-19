import type {
  CliCommandResult,
  CliError,
  OpenTodoItem,
  SearchMatchItem,
  UnavailableWorkspace,
  WorkspaceDescriptor,
} from './types.js'

export type FormattedOutput = {
  stdout: string
  stderr: string
}

const ensureTrailingNewline = (text: string): string =>
  text.length === 0 || text.endsWith('\n') ? text : `${text}\n`

const permissionsLabel = (canRead: boolean, canWrite: boolean): string => {
  const permissions: string[] = []
  if (canRead) permissions.push('read')
  if (canWrite) permissions.push('write')
  return permissions.length > 0 ? permissions.join(', ') : 'none'
}

const workspaceKeysLabel = (workspaces: readonly WorkspaceDescriptor[]): string =>
  workspaces.length > 0 ? workspaces.map((workspace) => workspace.workspace).join(', ') : 'none'

const formatWorkspaceTag = (workspace?: string, workspaceLabel?: string): string => {
  if (workspace && workspaceLabel && workspaceLabel !== workspace) {
    return `[${workspaceLabel} (${workspace})] `
  }
  if (workspace) return `[${workspace}] `
  if (workspaceLabel) return `[${workspaceLabel}] `
  return ''
}

const formatWorkspacesList = (workspaces: readonly WorkspaceDescriptor[]): string => {
  if (workspaces.length === 0) {
    return 'No workspaces are enabled on this connection.\n'
  }
  const lines = workspaces.map((workspace) => {
    const kind = workspace.daily ? 'daily' : 'single-file'
    const timeZone = workspace.time_zone ? `, time_zone=${workspace.time_zone}` : ''
    return `- ${workspace.workspace}: ${workspace.label} (${workspace.provider}, ${kind}${timeZone})`
  })
  return `Workspaces:\n${lines.join('\n')}\n`
}

const formatUnavailableWarning = (unavailable: UnavailableWorkspace): string =>
  `${unavailable.label} (${unavailable.workspace}) is unavailable: ${unavailable.error}`

const collectTextWarnings = (result: CliCommandResult): string[] => {
  if (!('warnings' in result)) return []
  const warnings = [...result.warnings]
  if ('unavailable_workspaces' in result) {
    for (const unavailable of result.unavailable_workspaces) {
      if (!warnings.some((warning) => warning.includes(unavailable.error))) {
        warnings.push(formatUnavailableWarning(unavailable))
      }
    }
  }
  return warnings
}

const formatWarnings = (warnings: readonly string[]): string =>
  warnings.map((warning) => `Warning: ${warning}\n`).join('')

const indentBlock = (block: string): string =>
  block
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n')

const formatSearchMatch = (match: SearchMatchItem): string => {
  const tag = formatWorkspaceTag(match.workspace, match.workspace_label)
  const title = match.day.human_title ? ` ${match.day.human_title}` : ''
  const kind = match.block_kind ? ` [${match.block_kind}]` : ''
  const lines = [`${tag}${match.day.day_id}${title}${kind}`]
  for (const block of match.matched_blocks) {
    lines.push(indentBlock(block))
  }
  return lines.join('\n')
}

const formatTodo = (todo: OpenTodoItem): string => {
  const tag = formatWorkspaceTag(todo.workspace, todo.workspace_label)
  return `${tag}${todo.day_id}:${todo.line_number} ${todo.text}`
}

const jsonPayload = (result: CliCommandResult): Record<string, unknown> => {
  switch (result.kind) {
    case 'help':
      return { help: result.text }
    case 'version':
      return { version: result.version }
    case 'login':
      return {
        endpoint: result.endpoint,
        backend: result.backend,
        mode: result.mode,
        canRead: result.canRead,
        canWrite: result.canWrite,
        workspaces: result.workspaces,
        warnings: result.warnings,
      }
    case 'logout':
      return {
        endpoint: result.endpoint,
        backend: result.backend,
        removed: result.removed,
        warnings: result.warnings,
      }
    case 'auth_status':
      return {
        authenticated: result.authenticated,
        endpoint: result.endpoint,
        endpointOverridden: result.endpointOverridden,
        tokenSource: result.tokenSource,
        ...(result.backend !== undefined ? { backend: result.backend } : {}),
        mode: result.mode,
        canRead: result.canRead,
        canWrite: result.canWrite,
        workspaces: result.workspaces,
        warnings: result.warnings,
      }
    case 'workspaces':
      return {
        mode: result.mode,
        workspaces: result.workspaces,
        warnings: result.warnings,
      }
    case 'day':
      return {
        requestedToday: result.requestedToday,
        day_id: result.day_id,
        ...(result.time_zone !== undefined ? { time_zone: result.time_zone } : {}),
        found: result.found,
        ...(result.workspace !== undefined ? { workspace: result.workspace } : {}),
        ...(result.workspace_label !== undefined
          ? { workspace_label: result.workspace_label }
          : {}),
        ...(result.day !== undefined ? { day: result.day } : {}),
        warnings: result.warnings,
      }
    case 'search':
      return {
        query: result.query,
        ...(result.filter !== undefined ? { filter: result.filter } : {}),
        ...(result.workspace !== undefined ? { workspace: result.workspace } : {}),
        count: result.count,
        results: result.results,
        unavailable_workspaces: result.unavailable_workspaces,
        warnings: result.warnings,
      }
    case 'todos':
      return {
        ...(result.workspace !== undefined ? { workspace: result.workspace } : {}),
        count: result.count,
        total_matches: result.total_matches,
        todos: result.todos,
        unavailable_workspaces: result.unavailable_workspaces,
        warnings: result.warnings,
      }
    case 'add':
      return {
        ...(result.workspace !== undefined ? { workspace: result.workspace } : {}),
        ...(result.workspace_label !== undefined
          ? { workspace_label: result.workspace_label }
          : {}),
        day_id: result.day_id,
        ...(result.time_zone !== undefined ? { time_zone: result.time_zone } : {}),
        created: result.created,
        position: result.position,
        operation_id: result.operation_id,
        content_chars: result.content_chars,
        ...(result.status !== undefined ? { status: result.status } : {}),
        ...(result.recovered !== undefined ? { recovered: result.recovered } : {}),
        ...(result.attention !== undefined ? { attention: result.attention } : {}),
        warnings: result.warnings,
      }
  }
}

const formatTextResult = (result: CliCommandResult): FormattedOutput => {
  const warnings = collectTextWarnings(result)
  const warningText = formatWarnings(warnings)

  switch (result.kind) {
    case 'help':
      return { stdout: ensureTrailingNewline(result.text), stderr: warningText }
    case 'version':
      return { stdout: `rivolo ${result.version}\n`, stderr: warningText }
    case 'login': {
      const lines = [
        `Logged in to ${result.endpoint}`,
        `Credential store: ${result.backend}`,
        `Mode: ${result.mode}`,
        `Permissions: ${permissionsLabel(result.canRead, result.canWrite)}`,
        `Workspaces: ${workspaceKeysLabel(result.workspaces)}`,
      ]
      return { stdout: `${lines.join('\n')}\n`, stderr: warningText }
    }
    case 'logout': {
      const credentialState = result.removed
        ? `Removed the local credential for ${result.endpoint} from ${result.backend}.`
        : `No local credential was stored for ${result.endpoint} in ${result.backend}.`
      const revocationNote =
        'Note: `rivolo logout` removes only the local credential. To revoke the token itself, open Rivolo Settings -> Agent Access.'
      return {
        stdout: `${credentialState}\n${revocationNote}\n`,
        stderr: warningText,
      }
    }
    case 'auth_status': {
      const source =
        result.tokenSource === 'env'
          ? 'RIVOLO_TOKEN environment variable'
          : (result.backend ?? 'OS credential store')
      const lines = [
        'Authenticated: yes',
        `Endpoint: ${result.endpoint}${result.endpointOverridden ? ' (overridden)' : ''}`,
        `Token source: ${source}`,
        `Mode: ${result.mode}`,
        `Permissions: ${permissionsLabel(result.canRead, result.canWrite)}`,
        `Workspaces: ${workspaceKeysLabel(result.workspaces)}`,
      ]
      return { stdout: `${lines.join('\n')}\n`, stderr: warningText }
    }
    case 'workspaces': {
      const body =
        result.mode === 'legacy'
          ? 'This token uses a legacy single-notebook connection and does not expose multiple workspaces.\n'
          : formatWorkspacesList(result.workspaces)
      return { stdout: body, stderr: warningText }
    }
    case 'day': {
      if (!result.found) {
        const target = `${result.day_id}${result.workspace ? ` (${result.workspace})` : ''}`
        return {
          stdout: '',
          stderr: `No entry found for ${target}.\n${warningText}`,
        }
      }
      const content = result.day?.content_md ?? ''
      const truncatedWarning = result.day?.content_truncated
        ? 'Warning: Entry content was truncated.\n'
        : ''
      return {
        stdout: content.length > 0 ? ensureTrailingNewline(content) : '',
        stderr: `${truncatedWarning}${warningText}`,
      }
    }
    case 'search': {
      if (result.count === 0 || result.results.length === 0) {
        return { stdout: 'No matches found.\n', stderr: warningText }
      }
      const body = result.results.map(formatSearchMatch).join('\n\n')
      return { stdout: `${body}\n`, stderr: warningText }
    }
    case 'todos': {
      if (result.count === 0 || result.todos.length === 0) {
        return { stdout: 'No open todos.\n', stderr: warningText }
      }
      const body = result.todos.map(formatTodo).join('\n')
      return { stdout: `${body}\n`, stderr: warningText }
    }
    case 'add': {
      const destination = result.workspace
        ? `workspace "${result.workspace}" day ${result.day_id}`
        : `day ${result.day_id}`
      const dayState = result.created ? 'new day created' : 'existing day updated'
      const lines = [
        `Added note to ${destination} (${result.position}; ${dayState}; day length: ${result.content_chars} chars).`,
        `Operation ID: ${result.operation_id}`,
      ]
      if (result.recovered) {
        lines.push('Write recovered from an earlier attempt with the same operation ID.')
      }
      if (result.status === 'attention' || result.attention) {
        lines.push(`Status: ${result.status ?? 'attention'}`)
        if (result.attention) lines.push(`Attention: ${result.attention}`)
      }
      return { stdout: `${lines.join('\n')}\n`, stderr: warningText }
    }
  }
}

export const formatCommandResult = (
  result: CliCommandResult,
  jsonMode: boolean,
): FormattedOutput => {
  if (jsonMode) {
    return {
      stdout: `${JSON.stringify(jsonPayload(result), null, 2)}\n`,
      stderr: '',
    }
  }
  return formatTextResult(result)
}

export const formatCommandError = (error: CliError, jsonMode: boolean): string => {
  if (jsonMode) {
    return `${JSON.stringify(
      {
        error: {
          code: error.code,
          message: error.message,
          exit_code: error.exitCode,
          ...(error.hint ? { hint: error.hint } : {}),
          ...(error.details ? { details: error.details } : {}),
        },
      },
      null,
      2,
    )}\n`
  }

  let output = `Error: ${error.message}\n`
  if (error.hint) {
    output += `Hint: ${error.hint}\n`
  }
  if (error.code === 'uncertain_write' && error.details) {
    const details = error.details
    const detailLines: string[] = []
    if (details.operation_id !== undefined) {
      detailLines.push(`Operation ID: ${String(details.operation_id)}`)
    }
    if (details.workspace !== undefined) {
      detailLines.push(`Workspace: ${String(details.workspace)}`)
    }
    if (details.day_id !== undefined) {
      detailLines.push(`Day ID: ${String(details.day_id)}`)
    }
    if (details.endpoint !== undefined) {
      detailLines.push(`Endpoint: ${String(details.endpoint)}`)
    }
    if (detailLines.length > 0) {
      output += `${detailLines.join('\n')}\n`
    }
  }
  return output
}
