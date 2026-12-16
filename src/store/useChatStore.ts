import { create } from 'zustand'
import { useWorkspaceStore } from '../lib/workspaceRuntime'

export type ChatCitation = {
  day: string
  quote: string
}

export type ChatUiMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  meta?: {
    citations: ChatCitation[]
    insertText?: string | null
    insertTargetDay?: string | null
    insertStatus?: 'applying' | 'applied' | 'failed'
    isStreaming?: boolean
  }
}

type MessagesUpdater = ChatUiMessage[] | ((messages: ChatUiMessage[]) => ChatUiMessage[])

type ChatState = {
  // The shown workspace's conversation.
  messages: ChatUiMessage[]
  // Conversations of workspaces that are not shown.
  stashed: Record<string, ChatUiMessage[]>
  setMessages: (nextMessages: MessagesUpdater) => void
  setWorkspaceMessages: (workspaceId: string, nextMessages: MessagesUpdater) => void
}

const apply = (current: ChatUiMessage[], next: MessagesUpdater) =>
  typeof next === 'function' ? next(current) : next

export const useChatStore = create<ChatState>((set) => ({
  messages: [],
  stashed: {},
  setMessages: (nextMessages) =>
    set((state) => ({ messages: apply(state.messages, nextMessages) })),
  // A reply that finishes after a switch lands in its own workspace's chat.
  setWorkspaceMessages: (workspaceId, nextMessages) =>
    set((state) => (useWorkspaceStore.getState().activeId === workspaceId
      ? { messages: apply(state.messages, nextMessages) }
      : { stashed: { ...state.stashed, [workspaceId]: apply(state.stashed[workspaceId] ?? [], nextMessages) } })),
}))

useWorkspaceStore.subscribe((state, previous) => {
  if (state.activeId === previous.activeId) return
  useChatStore.setState((chat) => {
    const { [state.activeId]: restored = [], ...rest } = chat.stashed
    return { messages: restored, stashed: { ...rest, [previous.activeId]: chat.messages } }
  })
})
