import { describe, it, expect } from 'vitest'
import { decideDropAction, countDraggedFiles } from '@/lib/terminalDrop'
import type { DropActionInput, DataTransferLike } from '@/lib/terminalDrop'

describe('decideDropAction', () => {
  const baseInput: DropActionInput = {
    kind: 'ssh',
    status: 'connected',
    fileCount: 1,
    prefMode: 'sftp',
    altKey: false
  }

  it('ignores serial connections', () => {
    expect(decideDropAction({ ...baseInput, kind: 'serial' })).toBe('ignore')
  })

  it('ignores non-connected states', () => {
    expect(decideDropAction({ ...baseInput, status: 'connecting' })).toBe('ignore')
    expect(decideDropAction({ ...baseInput, status: 'disconnected' })).toBe('ignore')
    expect(decideDropAction({ ...baseInput, status: 'error' })).toBe('ignore')
  })

  it('ignores zero file count', () => {
    expect(decideDropAction({ ...baseInput, fileCount: 0 })).toBe('ignore')
    expect(decideDropAction({ ...baseInput, fileCount: -1 })).toBe('ignore')
  })

  it('defaults to sftp when prefMode is null or dirty', () => {
    expect(decideDropAction({ ...baseInput, prefMode: null })).toBe('sftp')
    expect(decideDropAction({ ...baseInput, prefMode: undefined })).toBe('sftp')
  })

  it('uses sftp as base when prefMode is sftp or unset', () => {
    expect(decideDropAction({ ...baseInput, prefMode: 'sftp', altKey: false })).toBe('sftp')
    expect(decideDropAction({ ...baseInput, prefMode: undefined, altKey: false })).toBe('sftp')
  })

  it('flips to trzsz when altKey is pressed with sftp preference', () => {
    expect(decideDropAction({ ...baseInput, prefMode: 'sftp', altKey: true })).toBe('trzsz')
  })

  it('uses trzsz as base when prefMode is trzsz', () => {
    expect(decideDropAction({ ...baseInput, prefMode: 'trzsz', altKey: false })).toBe('trzsz')
  })

  it('flips back to sftp when altKey is pressed with trzsz preference (XOR)', () => {
    expect(decideDropAction({ ...baseInput, prefMode: 'trzsz', altKey: true })).toBe('sftp')
  })

  it('handles V1.x sessions without kind field (defaults to ssh)', () => {
    const input: DropActionInput = {
      kind: 'ssh',
      status: 'connected',
      fileCount: 2,
      altKey: false
    }
    expect(decideDropAction(input)).toBe('sftp')
  })
})

describe('countDraggedFiles', () => {
  it('returns 0 for null or undefined input', () => {
    expect(countDraggedFiles(null)).toBe(0)
    expect(countDraggedFiles(undefined)).toBe(0)
  })

  it('uses files.length when available (drop phase)', () => {
    const dt: DataTransferLike = { files: { length: 3 } }
    expect(countDraggedFiles(dt)).toBe(3)
  })

  it('filters items by kind=file when files.length is 0 (dragover on Windows)', () => {
    const dt: DataTransferLike = {
      files: { length: 0 },
      items: [
        { kind: 'file' },
        { kind: 'string' },
        { kind: 'file' }
      ]
    }
    expect(countDraggedFiles(dt)).toBe(2)
  })

  it('handles items without kind property', () => {
    const dt: DataTransferLike = {
      files: { length: 0 },
      items: [
        { kind: 'file' },
        {},
        { kind: 'file' }
      ]
    }
    expect(countDraggedFiles(dt)).toBe(2)
  })

  it('falls back to types containing "Files" when items are empty', () => {
    const dt: DataTransferLike = {
      files: { length: 0 },
      items: null,
      types: ['text/plain', 'Files']
    }
    expect(countDraggedFiles(dt)).toBe(1)
  })

  it('returns 0 when dragging command card (text/plain only, no Files type)', () => {
    const dt: DataTransferLike = {
      files: { length: 0 },
      items: [{ kind: 'string' }],
      types: ['text/plain']
    }
    expect(countDraggedFiles(dt)).toBe(0)
  })

  it('handles DataTransferItemList without Symbol.iterator (uses index)', () => {
    const dt: DataTransferLike = {
      files: null,
      items: { length: 2, 0: { kind: 'file' }, 1: { kind: 'file' } } as ArrayLike<{ kind?: string }>
    }
    expect(countDraggedFiles(dt)).toBe(2)
  })

  it('returns 0 when no files clues are found', () => {
    const dt: DataTransferLike = {
      files: { length: 0 },
      items: [],
      types: []
    }
    expect(countDraggedFiles(dt)).toBe(0)
  })
})
