import test from 'node:test'
import assert from 'node:assert/strict'
import { weightChanges, MAX_WEIGHT } from './admin.js'
import { refusal } from './send.js'
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from '@solana/kit'

const current = new Map([
  ['a', 100],
  ['b', 25],
])

test('only the weights that differ are changes', () => {
  assert.deepEqual(weightChanges(current, { a: 0, b: 25 }), [{ reserve: 'a', from: 100, to: 0 }])
  assert.deepEqual(weightChanges(current), [])
})

test('refuses new reserves and bad weights', () => {
  assert.throws(() => weightChanges(current, { c: 1 }), /does not allocate/)
  for (const w of [-1, 1.5, '5', NaN, MAX_WEIGHT + 1]) assert.throws(() => weightChanges(current, { a: w }), /whole number/)
  assert.throws(() => weightChanges(current, []), /Invalid weights/)
})

test('relays only what an admin of the vault signed', async () => {
  const signer = await generateKeyPairSigner()
  const wallet = signer.address
  const build = async (programAddress) => {
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1n }, m),
      (m) => appendTransactionMessageInstructions([{ programAddress }], m),
    )
    return getBase64EncodedWireTransaction(await signTransactionMessageWithSigners(message))
  }
  const ok = await build('KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd')
  assert.equal(await refusal(ok, wallet, [wallet]), null)
  assert.match(await refusal(ok, wallet, []), /not an admin/)
  assert.match(await refusal(await build('11111111111111111111111111111111'), wallet, [wallet]), /does not use/)
})
