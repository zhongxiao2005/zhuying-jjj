"""规划日期与前端时间轴统一为固定东八区，历史夏令时不改变选中的日历日期。"""

from datetime import timedelta, timezone


BEIJING = timezone(timedelta(hours=8))
