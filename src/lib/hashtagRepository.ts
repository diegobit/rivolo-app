import { getDatabase, runAtomicDatabaseMutation } from './db'
import { hasDirtyHashtags, readHashtagSuggestions, refreshHashtagIndex } from './hashtagIndex'
import { lazy } from './lazy'

export type HashtagDatabase = Pick<typeof import('./db'), 'getDatabase' | 'runAtomicDatabaseMutation'>

export const createHashtagRepository = ({ getDatabase, runAtomicDatabaseMutation }: HashtagDatabase) => {
  const findHashtagSuggestions = async (prefix: string, excludeDayId: string) => {
    const db = await getDatabase()
    if (hasDirtyHashtags(db)) await runAtomicDatabaseMutation(refreshHashtagIndex)
    return readHashtagSuggestions(db, prefix, excludeDayId)
  }
  return { findHashtagSuggestions }
}

export const { findHashtagSuggestions } = createHashtagRepository({
  getDatabase: lazy(() => getDatabase),
  runAtomicDatabaseMutation: lazy(() => runAtomicDatabaseMutation),
})
