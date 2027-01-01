import React from "react"
import { useQuery } from "@tanstack/react-query"
import { Initials } from "../brand"
import { api } from "../v2-api"

/** The signed-in person's Slack profile picture once they have linked Slack, otherwise their initials. */
export function AccountAvatar({ name }: { name: string }) {
  const { data } = useQuery({
    queryKey: ["slack-avatar"], queryFn: () => api.slackAvatar(), staleTime: 60 * 60_000, retry: false,
  })
  const [failed, setFailed] = React.useState<string>()
  const url = data?.avatarUrl
  return url && failed !== url
    ? <img className="initials" src={url} alt="" referrerPolicy="no-referrer" onError={() => setFailed(url)} />
    : <Initials name={name} />
}
