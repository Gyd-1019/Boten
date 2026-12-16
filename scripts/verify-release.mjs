import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

const target = process.env.BATON_TARGET
const expectedExtension = target === 'win' ? '.exe' : target === 'mac' ? '.dmg' : target === 'linux' ? '.AppImage' : ''

if (!expectedExtension) throw new Error(`Unsupported BATON_TARGET: ${target ?? '<missing>'}`)

const releaseDirectory = join(process.cwd(), 'release')
const artifacts = await readdir(releaseDirectory, { withFileTypes: true })
const matches = artifacts.filter((entry) => entry.isFile() && entry.name.endsWith(expectedExtension))
  .map((entry) => join(releaseDirectory, entry.name))
if (!matches.length) throw new Error(`No ${expectedExtension} release artifact was found.`)

process.stdout.write(`Release artifact verified: ${matches.join(', ')}\n`)
