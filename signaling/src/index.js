import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi'
import { withTurn } from './turn.js'
import { admit } from './budget.js'
import { service } from './service.js'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const api = new ApiGatewayManagementApiClient({ endpoint: process.env.ENDPOINT })
const post = (ConnectionId, payload) =>
  api.send(
    new PostToConnectionCommand({
      ConnectionId,
      Data: Buffer.from(JSON.stringify(payload)),
    }),
  )
const handle = service(db, process.env.ROOMS, process.env.CONNECTIONS, withTurn(post))

export async function handler({ requestContext, body }) {
  const { routeKey, connectionId } = requestContext
  try {
    if (!(await admit(db, process.env.CONNECTIONS, requestContext, body))) {
      if (routeKey === 'sendmessage') await post(connectionId, { type: 'error', reason: 'limited' })
      return { statusCode: 429 }
    }
    await handle(routeKey, connectionId, body)
    return { statusCode: 200 }
  } catch (error) {
    if (error.name === 'GoneException') return { statusCode: 200 }
    if (routeKey === 'sendmessage') {
      await post(connectionId, { type: 'error', reason: 'server' }).catch(() => {})
    }
    return { statusCode: 500 }
  }
}
