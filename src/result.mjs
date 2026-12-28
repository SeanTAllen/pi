export function result(details) {
  return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
}
