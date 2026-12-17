import { createHash } from 'node:crypto'
import { UpdateCommand } from '@aws-sdk/lib-dynamodb'

// Shared across Lambda instances. Only trust API Gateway's source IP, never
// a forwarded header or message field. Reuse the existing TTL table.
export async function admit(db, table, context, body, time = Math.floor(Date.now() / 1000)) {
  const { routeKey, connectionId, identity } = context
  if (routeKey !== '$connect' && routeKey !== 'sendmessage') return true
  const source = identity?.sourceIp || connectionId
  const hash = createHash('sha256').update(source).digest('hex')
  let group = 'frames', max = 300
  if (routeKey === '$connect') {
    group = 'connect'
    max = 40
  } else if (typeof body === 'string' && body.length <= 30000) {
    try {
      const type = JSON.parse(body)?.type
      if (type === 'create') { group = 'create'; max = 10 }
      if (type === 'join' || type === 'resume') { group = 'bind'; max = 40 }
    } catch { /* malformed frames also count */ }
  }
  const bucket = Math.floor(time / 60)
  try {
    await db.send(new UpdateCommand({
      TableName: table,
      Key: { connectionId: 'limit:' + group + ':' + hash + ':' + bucket },
      UpdateExpression: 'SET expiresAt = :ttl ADD hits :one',
      ConditionExpression: 'attribute_not_exists(hits) OR hits < :max',
      ExpressionAttributeValues: { ':one': 1, ':max': max, ':ttl': (bucket + 2) * 60 },
    }))
    return true
  } catch (error) {
    if (error.name === 'ConditionalCheckFailedException') return false
    throw error
  }
}
