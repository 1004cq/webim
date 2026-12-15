import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi'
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
const handle = service(db, process.env.ROOMS, process.env.CONNECTIONS, post)

export async function handler({ requestContext: { routeKey, connectionId }, body }) {
  try {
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
